#!/usr/bin/env node
// 取指定公众号某篇文章的全文并发到飞书（一次性工具，可与定时任务互补）。
//
// 用法：
//   node fetch_full.mjs                       取最近 2 天内最新一篇，发到 config.json 里的群
//   node fetch_full.mjs --days 3              放宽时间窗
//   node fetch_full.mjs --title 关键位置       按标题片段挑文章
//   node fetch_full.mjs --no-send             只打印，不发送
//   node fetch_full.mjs --watch 8 --attempts 18   微信风控时每 8 分钟重试，最多 18 次
//
// 退出码：0 已发送；3 仍在被微信风控拦截；1 其它错误

import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchAccountArticles, readArticle, SourceBlocked } from './lib/sogou.mjs';
import { sendMarkdown } from './lib/feishu.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const DAYS = Number(arg('days', 2));
const TITLE = arg('title', '');
const WATCH = Number(arg('watch', 0));
const ATTEMPTS = Number(arg('attempts', 1));
const SEND = !argv.includes('--no-send');

const config = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const stateDir = process.env.WX_DIGEST_STATE || join(process.env.HOME, '.dsh/state/wechat-digest');
mkdirSync(join(stateDir, 'logs'), { recursive: true });
const logPath = join(stateDir, 'logs', 'fulltext.log');

const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(logPath, `${line}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');

function compose(article) {
  const body = article.text.replace(/\n{2,}/g, '\n');
  return [
    `**${article.account || config.accountName}｜${article.title}**`,
    `${article.publishedText} · 全文（${article.text.length} 字）`,
    '',
    body,
  ].join('\n');
}

async function once() {
  const items = await searchAccountArticles(config.accountName);
  const cutoff = Date.now() - DAYS * 86400 * 1000;
  const candidates = items.filter((i) => {
    if (TITLE && !i.title.includes(TITLE)) return false;
    if (i.date && new Date(`${i.date}T23:59:59`).getTime() < cutoff) return false;
    return true;
  });
  if (!candidates.length) {
    log(`没有符合条件的候选文章（索引里 ${items.length} 条：${items.map((i) => `${i.date} ${i.title}`).join(' / ')}）`);
    return { ok: false, reason: 'no-candidate' };
  }
  const target = candidates[0];
  log(`目标：${target.date} ${target.title}`);
  // 值守重试时用轻量单发（不跑 CDP、不做批内重试），把请求量压到最低
  const article = await readArticle(target.href, { attempts: 1, cdp: false });
  log(`取到全文 ${article.text.length} 字：${article.title}（${article.publishedText}）`);

  const md = compose(article);
  if (SEND) {
    const msgId = await sendMarkdown({
      chatId: config.chatId,
      markdown: md,
      idempotencyKey: `full-${article.title.slice(0, 20)}-${article.publishedText}`.slice(0, 50),
    });
    log(`已发送到飞书（message_id=${msgId || 'unknown'}）`);
  } else {
    log(`--- 预览 ---\n${md.slice(0, 800)}`);
  }
  writeFileSync(join(stateDir, 'logs', `fulltext-${new Date().toISOString().slice(0, 10)}.md`), md);
  return { ok: true };
}

async function main() {
  let lastErr = null;
  for (let i = 1; i <= Math.max(ATTEMPTS, 1); i++) {
    try {
      const res = await once();
      if (res.ok) return 0;
      if (res.reason === 'no-candidate') return 0;
    } catch (err) {
      lastErr = err;
      log(`第 ${i} 次失败：${err.message}`);
      if (!(err instanceof SourceBlocked)) throw err;
    }
    if (i < ATTEMPTS) {
      const wait = WATCH > 0 ? WATCH * 60 * 1000 : 60 * 1000;
      log(`等待 ${(wait / 60000).toFixed(1)} 分钟后重试（${i}/${ATTEMPTS}）`);
      await sleep(wait);
    }
  }
  log(`重试用尽，仍被拦截：${lastErr ? lastErr.message : 'unknown'}`);
  return 3;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    log(`运行失败：${err.stack || err.message}`);
    process.exitCode = 1;
  });
