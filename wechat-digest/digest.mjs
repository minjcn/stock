#!/usr/bin/env node
// 每日 21:00 抓取公众号「猎龙阳神」当日文章并总结，推送到飞书。
//
// 用法：
//   node digest.mjs               正常跑一次（抓取 → 总结 → 发送）
//   node digest.mjs --dry-run     只抓取和总结，不发送
//   node digest.mjs --force       忽略已总结记录，重跑当天
//   node digest.mjs --verbose     打印更多日志

import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchAccountArticles, readArticle, SourceBlocked } from './lib/sogou.mjs';
import { summarize } from './lib/summarize.mjs';
import { sendMarkdown } from './lib/feishu.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const FORCE = argv.includes('--force');
const VERBOSE = argv.includes('--verbose');

const config = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
if (process.env.WX_DIGEST_LOOKBACK_HOURS) {
  config.lookbackHours = Number(process.env.WX_DIGEST_LOOKBACK_HOURS);
}
const stateDir = process.env.WX_DIGEST_STATE || join(process.env.HOME, '.dsh/state/wechat-digest');
mkdirSync(stateDir, { recursive: true });
mkdirSync(join(stateDir, 'logs'), { recursive: true });
const statePath = join(stateDir, 'state.json');
const logPath = join(stateDir, 'logs', `${new Date().toISOString().slice(0, 10)}.log`);

const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { seen: {}, lastQuietDate: null, lastRun: null };
state.seen = state.seen || {};

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(logPath, `${line}\n`);
}
function debug(msg) {
  if (VERBOSE) log(msg);
}
function saveState() {
  state.lastRun = new Date().toISOString();
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtMonthDay = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "2026年11月26日 20:59" → Date */
function parsePublished(text) {
  const m = String(text || '').match(/(20\d{2})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 12, m[5] ? +m[5] : 0);
}

function articleKey(article) {
  return `${article.publishedText || ''}|${article.title}`.replace(/\s+/g, ' ').slice(0, 160);
}

/** 搜狗签名直链会过期，只有带 __biz+sn 的永久链接才展示 */
function isPermanentLink(url) {
  return Boolean(url && /[?&]__biz=/.test(url) && /[?&]sn=[0-9a-f]{16,}/i.test(url));
}

function compose({ articles, quietNote }) {
  const now = new Date();
  const head = `**${config.accountName} · ${fmtMonthDay(now)} 日报**`;
  if (!articles.length) {
    return [
      head,
      '',
      quietNote || '今天没有新文章。',
      '',
      '> 数据来源：搜狗微信索引；若公众号刚发布，索引可能延迟，次日会补上。',
    ].join('\n');
  }
  const parts = [head, '', `本次收录 ${articles.length} 篇。`];
  articles.forEach((a, i) => {
    const when = a.published ? `${fmtMonthDay(a.published)} ${pad(a.published.getHours())}:${pad(a.published.getMinutes())}` : '';
    parts.push('', `**${i + 1}）${a.title}**${when ? `（${when}）` : ''}`, '', a.summary);
    if (isPermanentLink(a.canonicalUrl)) parts.push('', `原文：${a.canonicalUrl}`);
  });
  parts.push('', '> 摘要由 AI 生成，仅供速览；投资判断请回到原文。');
  return parts.join('\n');
}

/** 正文被风控拦下时，起一个值守任务，稍后自己把全文补发到群里（同一时刻只有一个） */
function maybeStartFulltextWatcher() {
  const mins = new Date().getHours() * 60 + new Date().getMinutes();
  if (mins < 21 * 60 + 20) return;
  const pidFile = join(stateDir, 'fulltext-watcher.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    try {
      if (pid) process.kill(pid, 0); // 还活着
      log('全文值守任务已在运行，不再重复启动');
      return;
    } catch {
      try { unlinkSync(pidFile); } catch {}
    }
  }
  try {
    const child = spawn(process.execPath, [join(HERE, 'fetch_full.mjs'), '--days', '2', '--watch', '9', '--attempts', '12'], {
      cwd: HERE,
      detached: true,
      stdio: 'ignore',
    });
    writeFileSync(pidFile, String(child.pid));
    child.unref();
    log(`已启动全文值守任务（pid=${child.pid}，每 9 分钟重试，最多 12 次）`);
  } catch (err) {
    log(`启动全文值守任务失败：${err.message}`);
  }
}

async function collect() {
  debug('searching sogou weixin vertical…');
  const found = await searchAccountArticles(config.accountName);
  log(`候选文章 ${found.length} 条（来源已过滤为「${config.accountName}」）`);

  const cutoff = Date.now() - config.lookbackHours * 3600 * 1000;
  const picked = [];
  const failed = [];
  for (const item of found) {
    if (picked.length >= config.maxArticles) break;
    if (item.date && new Date(`${item.date}T23:59:59`).getTime() < cutoff) {
      debug(`skip (too old): ${item.title} ${item.date}`);
      continue;
    }
    if (!FORCE && Object.keys(state.seen).some((k) => k.endsWith(`|${item.title}`))) {
      debug(`skip (already summarized): ${item.title}`);
      continue;
    }
    try {
      const article = await readArticle(item.href).catch(async (err) => {
        log(`首次读取失败（${err.message}），20 秒后重试`);
        await new Promise((r) => setTimeout(r, 20000));
        return readArticle(item.href);
      });
      if (!article.account.includes(config.accountName)) {
        debug(`skip (other account ${article.account}): ${article.title}`);
        continue;
      }
      const published = parsePublished(article.publishedText);
      if (published && published.getTime() < cutoff) {
        debug(`skip (published ${article.publishedText}): ${article.title}`);
        continue;
      }
      const key = articleKey(article);
      if (!FORCE && state.seen[key]) {
        debug(`skip (seen ${key})`);
        continue;
      }
      picked.push({ ...article, published, key, matchedDate: item.date });
      log(`命中：${article.title}（${article.publishedText}）`);
    } catch (err) {
      log(`读取失败，跳过：${item.title} — ${err.message}`);
      const withinWindow = !item.date || new Date(`${item.date}T23:59:59`).getTime() >= cutoff;
      if (withinWindow) failed.push({ ...item, reason: err.message });
    }
  }

  for (const a of picked) {
    log(`总结中：${a.title}（正文 ${a.text.length} 字）`);
    try {
      a.summary = await summarize({
        accountName: config.accountName,
        article: a,
        maxChars: Math.min(700, Math.floor(config.summaryMaxChars / Math.max(picked.length, 1))),
      });
    } catch (err) {
      log(`总结失败，改用摘录：${err.message}`);
      a.summary = `- （AI 总结不可用，摘录前 200 字）${a.text.slice(0, 200).replace(/\s+/g, ' ')}…`;
    }
  }

  return { picked, found, failed };
}

async function main() {
  log(`=== 开始抓取 ${config.accountName}（dry-run=${DRY_RUN}）`);
  let result;
  try {
    result = await collect();
  } catch (err) {
    if (!(err instanceof SourceBlocked)) throw err;
    log(`来源被拦截（${err.message}），60 秒后重试一次`);
    await new Promise((r) => setTimeout(r, 60000));
    try {
      result = await collect();
    } catch (err2) {
      if (!(err2 instanceof SourceBlocked)) throw err2;
      const now = new Date();
      const mins = now.getHours() * 60 + now.getMinutes();
      const todayKey = fmtDate(now);
      const lastNotice = state.lastBlockedNoticeDate;
      const daysSinceNotice = lastNotice
        ? Math.round((new Date(todayKey) - new Date(lastNotice)) / 86400000)
        : 99;
      if (mins >= 21 * 60 + 25 && daysSinceNotice >= 3) {
        const note = [
          `**${config.accountName} · ${fmtMonthDay(now)} 日报**`,
          '',
          `抓取「${config.accountName}」的数据源仍被拦截（${err2.message}），今晚没有新内容可发。`,
          '搜狗和微信都按 IP 拦截本机请求，重启光猫换个出口 IP 通常就能恢复；也可以把文章正文直接发我。',
        ].join('\n');
        if (DRY_RUN) {
          log('--- dry-run 拦截说明 ---\n' + note);
        } else {
          await sendMarkdown({
            chatId: config.chatId,
            markdown: note,
            idempotencyKey: `wxdigest-blocked-${todayKey}`,
          });
          state.lastBlockedNoticeDate = todayKey;
          log('已发送「抓取被拦截」说明');
        }
        saveState();
      }
      log(`抓取失败，退出：${err2.message}`);
      process.exitCode = 3;
      return;
    }
  }

  const { picked } = result;
  const today = fmtDate(new Date());
  state.digestDates = state.digestDates || [];
  let quietNote = null;
  if (!picked.length) {
    const latest = result.found[0];
    const blocked = (result.failed || [])[0];
    if (blocked) {
      if (!DRY_RUN) maybeStartFulltextWatcher();
      quietNote = [
        `有更新《${blocked.title}》${blocked.date ? `（${blocked.date}）` : ''}，但正文被微信风控拦截，暂时读不到全文。`,
        blocked.snippet ? `搜狗摘要：${blocked.snippet}` : '',
        '稍后会自动再试；也可以直接在微信里打开该公众号查看。',
      ]
        .filter(Boolean)
        .join('\n');
    } else {
      quietNote = latest
        ? `今天没有新文章。索引里最近一篇是 ${latest.date || '未知日期'}《${latest.title}》。`
        : '今天没有新文章（索引里也没有检索到近期文章）。';
    }
  }

  const markdown = compose({ articles: picked, quietNote });
  if (!picked.length && !config.sendWhenQuiet) {
    log('无新文章且不发送空日报，退出');
    saveState();
    return;
  }

  const digestedToday = state.digestDates.includes(today);
  if (!picked.length && digestedToday) {
    log('今天已发过日报，本次没有新增内容，跳过发送');
    saveState();
    return;
  }
  if (!picked.length && state.lastQuietDate === today && !FORCE) {
    log('今天已发过「无更新」提示，跳过重复发送');
    saveState();
    return;
  }

  if (DRY_RUN) {
    log('--- dry-run 输出 ---\n' + markdown);
  } else {
    const msgId = await sendMarkdown({
      chatId: config.chatId,
      markdown,
      idempotencyKey: `wxdigest-${fmtDate(new Date())}-${picked.length}`,
    });
    log(`已发送到飞书 ${config.chatId}（message_id=${msgId || 'unknown'}）`);
  }

  if (picked.length) {
    for (const a of picked) state.seen[a.key] = { title: a.title, published: a.publishedText, at: today };
    state.digestDates = [...new Set([...state.digestDates, today])].slice(-30);
  } else {
    state.lastQuietDate = today;
  }
  // 只保留最近 200 条记录
  const keys = Object.keys(state.seen);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete state.seen[k];
  saveState();
  log(`=== 完成：新文章 ${picked.length} 篇`);
}

main().catch((err) => {
  log(`运行失败：${err.stack || err.message}`);
  process.exitCode = 1;
});
