// 通过 CDP 驱动本机 Chrome 读取单个页面（真实时间推进，不注入虚拟时钟）。
// 微信的「环境异常」校验对 fake-timer 敏感，所以正文读取走这条路径；
// 搜狗结果页那种 Next.js 渲染用 --dump-dom 就够。

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Session {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'cdp error'));
      else p.resolve(msg.result);
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 20000) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

function startChrome({ chromePath, profile }) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-extensions',
    '--mute-audio',
    '--lang=zh-CN',
    `--user-data-dir=${profile}`,
    `--user-agent=${UA}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  const proc = spawn(chromePath || process.env.CHROME_PATH || DEFAULT_CHROME, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return proc;
}

/**
 * 用 CDP 打开 url，等 #js_content 出现后取回正文。
 * @returns {Promise<{html: string, title: string, account: string, publishedText: string, canonicalUrl: string, text: string}>}
 */
export async function readPageViaCdp(url, { timeoutMs = 75000, bodyTimeoutMs = 20000 } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'wxdigest-cdp-'));
  const proc = startChrome({ profile });
  let ws;
  let sessionId;
  let targetId;

  const cleanup = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      /* 临时目录残留不影响结果 */
    }
  };

  const deadline = Date.now() + timeoutMs;
  const guard = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('cdp read timeout')), timeoutMs).unref?.();
  });

  const work = (async () => {
    // 从 stderr 里读 DevTools 端点
    let wsUrl;
    let errBuf = '';
    proc.stderr.on('data', (d) => {
      errBuf += d.toString();
      const m = errBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !wsUrl) wsUrl = m[1];
    });
    while (!wsUrl && Date.now() < deadline) {
      await sleep(100);
      if (proc.exitCode !== null) throw new Error(`chrome exited early: ${errBuf.slice(-200)}`);
    }
    if (!wsUrl) throw new Error('chrome devtools endpoint not ready');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('cdp connect failed')), { once: true });
    });
    const s = new Session(ws);

    const created = await s.send('Target.createTarget', { url: 'about:blank' });
    targetId = created.targetId;
    const attached = await s.send('Target.attachToTarget', { targetId, flatten: true });
    sessionId = attached.sessionId;
    await s.send('Page.enable', {}, sessionId);
    await s.send('Page.navigate', { url }, sessionId, 30000);

    const bodyDeadline = Date.now() + bodyTimeoutMs;
    while (Date.now() < bodyDeadline) {
      await sleep(700);
      try {
        const probe = await s.send(
          'Runtime.evaluate',
          { expression: 'Boolean(document.querySelector("#js_content"))', returnByValue: true },
          sessionId,
          8000,
        );
        if (probe.result?.value) break;
      } catch {
        /* page may still be navigating */
      }
    }

    const res = await s.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const t = (sel) => (document.querySelector(sel)?.innerText || '').trim();
          const body = document.querySelector('#js_content');
          const text = body ? body.innerText : '';
          return {
            url: location.href,
            title: (t('#activity-name') || document.title || '').replace(/\\s+/g, ' ').trim(),
            account: t('#js_name').replace(/\\s+/g, ' ').trim(),
            publishedText: t('#publish_time').replace(/\\s+/g, ' ').trim(),
            canonicalUrl: (document.querySelector('meta[property="og:url"]')?.content || ''),
            biz: (window.__biz || (window.biz) || ''),
            mid: (window.mid || ''),
            idx: (window.idx || ''),
            sn: (window.sn || ''),
            text,
            hasBody: Boolean(body),
          };
        })()`,
        returnByValue: true,
      },
      sessionId,
      15000,
    );
    return res.result?.value || {};
  })();

  work.catch(() => {}); // race 已结算后 work 仍可能拒绝，吞掉避免 unhandledRejection
  try {
    return await Promise.race([work, guard]);
  } finally {
    try {
      if (sessionId && targetId) {
        // 尽力关闭，失败无妨
      }
    } catch {
      /* ignore */
    }
    cleanup();
  }
}
