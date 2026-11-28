// One-shot summarisation through the local `dsh headless` CLI (DeepSeek account).
import { spawn } from 'node:child_process';

const DSH = process.env.DSH_BIN || `${process.env.HOME}/.dsh/services/superagent/bin/dsh`;

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`summarizer timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`dsh headless exit ${code}: ${err.slice(-400)}`));
      else resolve(out);
    });
  });
}

export function buildPrompt({ accountName, article, maxChars }) {
  const body = article.text.length > 7000 ? `${article.text.slice(0, 7000)}\n……（截断）` : article.text;
  return [
    `你在为一位关注A股的读者写公众号「${accountName}」的读后摘要。`,
    '要求：只依据下面正文，不补充外部信息，不编造数字；语言简洁、信息密度高；输出纯文本，不要标题层级符号。',
    '输出格式（严格三段）：',
    '主旨：一句话说清这篇在讲什么（≤40字）',
    '要点：3-5 条，每条一行，以「- 」开头，保留关键数字与板块/个股名称',
    '观点：作者的情绪与倾向、给读者的提示（≤60字，若文中没有就写「文中未直接给操作建议」）',
    '',
    `标题：${article.title}`,
    `发布时间：${article.publishedText}`,
    '正文：',
    body,
    '',
    `总字数控制在${maxChars}字以内。`,
  ].join('\n');
}

/** Returns the cleaned model answer (log lines from the CLI stripped). */
export async function summarize({ accountName, article, maxChars = 700 }) {
  const prompt = buildPrompt({ accountName, article, maxChars });
  const raw = await run(DSH, ['headless', prompt], 180000);
  const lines = raw
    .split('\n')
    .filter((l) => !/^\[[a-z0-9-]+\]/i.test(l.trim()) && !/^\s*$/.test(l));
  const text = lines.join('\n').trim();
  if (!text) throw new Error('empty summary');
  return text;
}
