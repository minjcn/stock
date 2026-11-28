// 用本机 Chrome 的 `--dump-dom` 取渲染后的 HTML（零依赖、每次独立进程）。
// `--headless=new` + `--virtual-time-budget` 让 Next.js 页面和公众号文章都完成渲染。

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class BrowserFetchError extends Error {}

/**
 * 渲染并返回页面 HTML。
 * @returns {Promise<{html: string, stderr: string}>}
 */
export function dumpDom(url, { chromePath, timeoutMs = 45000, virtualTimeMs = 12000 } = {}) {
  const chrome = chromePath || process.env.CHROME_PATH || DEFAULT_CHROME;
  const profile = mkdtempSync(join(tmpdir(), 'wxdigest-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-extensions',
    '--disable-background-networking',
    '--hide-scrollbars',
    '--mute-audio',
    '--lang=zh-CN',
    `--user-data-dir=${profile}`,
    `--user-agent=${DESKTOP_UA}`,
    ...(virtualTimeMs ? [`--virtual-time-budget=${virtualTimeMs}`] : []),
    '--dump-dom',
    url,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let html = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new BrowserFetchError(`chrome dump-dom timeout after ${timeoutMs}ms: ${url}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => (html += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      rmSync(profile, { recursive: true, force: true });
      if (settled) return;
      settled = true;
      if (code !== 0 && !html) {
        reject(new BrowserFetchError(`chrome exit ${code}: ${err.slice(-300)}`));
      } else {
        resolve({ html, stderr: err });
      }
    });
  });
}

export function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** HTML → 纯文本（保留段落换行） */
export function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|li|h\d|tr)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 抓 HTML 里某个标签的 innerText（按 id/class 选择器简化版） */
export function innerTextByTag(html, tag, idOrClass) {
  const re = new RegExp(
    `<${tag}(?=[^>]*(${idOrClass}))[^>]*>([\\s\\S]*?)</${tag}>`,
    'i',
  );
  const m = String(html || '').match(re);
  return m ? htmlToText(m[2]).replace(/\s+/g, ' ').trim() : '';
}

export { DESKTOP_UA, DEFAULT_CHROME };
