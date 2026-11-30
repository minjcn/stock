// 搜狗微信垂搜解析 + 公众号文章抽取（基于 Chrome --dump-dom 的 HTML）。

import { dumpDom, htmlToText, decodeEntities, BrowserFetchError } from './chrome.mjs';
import { readPageViaCdp } from './cdpread.mjs';

const SOGOU_VERTICAL = 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=';

export class SourceBlocked extends Error {}

/** launchd 环境下 Chrome 冷启动可能较慢，渲染失败（超时）时重试几次 */
async function dumpDomWithRetry(url, opts = {}, attempts = 3, gapMs = 4000) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await dumpDom(url, { timeoutMs: 60000, ...opts });
    } catch (err) {
      lastErr = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, gapMs));
    }
  }
  throw lastErr;
}

/** 搜狗卡片：<div class="result-card-wrap"> … <a href="mp.weixin.qq.com/s?...">标题</a> … 公众号 日期 */
function parseCards(html) {
  const chunks = String(html).split('result-card-wrap');
  const cards = [];
  for (const chunk of chunks.slice(1)) {
    const trimmed = chunk.startsWith('<') ? chunk : chunk.slice(chunk.indexOf('>') + 1);
    const linkMatch = trimmed.match(/href="(https?:\/\/mp\.weixin\.qq\.com\/s\?[^"]+)"/);
    if (!linkMatch) continue;
    const href = decodeEntities(linkMatch[1]);
    const titleMatch = trimmed.match(/<a[^>]*href="https?:\/\/mp\.weixin\.qq\.com\/s\?[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    const text = htmlToText(trimmed).replace(/\s+/g, ' ').trim();
    cards.push({
      href,
      title: titleMatch ? htmlToText(titleMatch[1]).replace(/\s+/g, ' ').trim() : '',
      text,
    });
  }
  return cards;
}

/**
 * 搜索公众号最近文章。返回 [{ href, title, date }]，按搜狗排序（新的通常在前）。
 */
export async function searchAccountArticles(accountName, opts = {}) {
  const url = SOGOU_VERTICAL + encodeURIComponent(accountName);
  const { html } = await dumpDomWithRetry(url, { virtualTimeMs: 12000, ...opts });

  if (/\/captcha\//.test(html) && /antip=/.test(html)) {
    throw new SourceBlocked('sogou captcha page');
  }
  if (/请登录后继续查看内容/.test(html)) {
    throw new SourceBlocked('sogou login wall');
  }

  const cards = parseCards(html);
  const items = [];
  const seenTitles = new Set();
  for (const card of cards) {
    const flat = card.text;
    if (!flat.includes(accountName)) continue; // 来源公众号必须是我们关注的那个
    const dateMatch = flat.match(/(20\d{2}-\d{2}-\d{2})/);
    const title = (card.title || flat).slice(0, 120);
    if (seenTitles.has(title)) continue;
    seenTitles.add(title);
    items.push({
      href: card.href,
      title,
      date: dateMatch ? dateMatch[1] : null,
      snippet: snippetOf(flat, title, accountName),
    });
  }
  if (!items.length && !cards.length) throw new SourceBlocked('sogou returned no wechat results');
  return items;
}

/** 用 __biz/mid/idx/sn 拼永久链接 */
function canonicalLink(meta) {
  const biz = meta('biz');
  const mid = meta('mid');
  const idx = meta('idx');
  const sn = meta('sn');
  if (!biz || !mid || !sn) return '';
  return `https://mp.weixin.qq.com/s?__biz=${encodeURIComponent(biz)}&mid=${mid}&idx=${idx || 1}&sn=${sn}`;
}

/** 卡片文本 → 去掉标题/公众号/日期后的摘要片段 */
function snippetOf(flat, title, accountName) {
  let t = flat;
  if (title) t = t.replace(title, ' ');
  t = t.replace(accountName, ' ');
  t = t.replace(/20\d{2}-\d{2}-\d{2}/, ' ');
  // 卡片切分可能截断标签，残留的 HTML 属性/尖括号一并清掉
  t = t.replace(/[a-z-]+="[^"]*"/gi, ' ');
  t = t.replace(/[<>]/g, ' ');
  t = t.replace(/\{\s*\}|\{\s*"/g, ' ');
  t = t.replace(/\s+/g, ' ').trim().replace(/…+$/, '');
  return t.slice(0, 120).trim();
}

/** 文章正文（#js_content）与元信息 */
export function parseArticle(html) {
  const titleMatch = html.match(/id="activity-name"[^>]*>([\s\S]*?)<\/h1>/i);
  const accountMatch = html.match(/id="js_name"[^>]*>([\s\S]*?)<\/a>/i);
  const timeMatch = html.match(/id="publish_time"[^>]*>([\s\S]*?)<\/em>/i);
  const bodyMatch = html.match(/<div[^>]*id="js_content"[^>]*>([\s\S]*?)<\/div>\s*(?:<script|<div[^>]*id="js_pc_qr_code")/i);
  const ogMatch = html.match(/<meta[^>]*property="og:url"[^>]*content="([^"]*)"/i);
  const meta = (name) => {
    const m = html.match(new RegExp(`var\\s+${name}\\s*=\\s*[\"']([^\"']+)[\"']`));
    return m ? m[1] : '';
  };

  const clean = (s) => htmlToText(s || '').replace(/\s+/g, ' ').trim();
  const body = bodyMatch ? htmlToText(bodyMatch[1]) : '';
  return {
    title: clean(titleMatch && titleMatch[1]),
    account: clean(accountMatch && accountMatch[1]),
    publishedText: clean(timeMatch && timeMatch[1]),
    text: body,
    canonicalUrl: canonicalLink(meta) || (ogMatch ? decodeEntities(ogMatch[1]) : ''),
  };
}

/**
 * 读取一篇文章。mp.weixin 的「环境异常」验证是抽样式的，隔几秒重进通常能过，故带重试。
 */
export async function readArticle(href, { attempts = 4, gapMs = 6000, cdp = true, ...opts } = {}) {
  // 1) CDP（真实时间推进）优先
  if (cdp) try {
    const page = await readPageViaCdp(href, { timeoutMs: 70000, bodyTimeoutMs: 18000 });
    if (page.hasBody && page.text) {
      const fromVars = canonicalLink((n) => page[n] || '');
      return {
        title: page.title,
        account: page.account,
        publishedText: page.publishedText,
        canonicalUrl: fromVars || page.canonicalUrl,
        text: page.text.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
      };
    }
  } catch {
    /* 落到 dump-dom 兜底 */
  }

  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const { html } = await dumpDom(href, { virtualTimeMs: 8000, ...opts });
      if (!/id="js_content"/.test(html) && /secitptpage|wappoc_appmsgcaptcha|环境异常/.test(html)) {
        throw new SourceBlocked('mp.weixin verify page');
      }
      const article = parseArticle(html);
      if (!article.text) throw new SourceBlocked('article body missing');
      return article;
    } catch (err) {
      lastErr = err;
      const retryable = err instanceof SourceBlocked || err instanceof BrowserFetchError;
      if (!retryable || i === attempts) break;
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }
  throw lastErr;
}
