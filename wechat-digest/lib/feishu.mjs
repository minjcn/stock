// Delivery to Feishu through the local lark-cli (bot identity).
import { spawn } from 'node:child_process';

const LARK = process.env.LARK_CLI || `${process.env.HOME}/.dsh/state/superagent/worker-bin/lark-cli`;

function runWithStdin(cmd, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`lark-cli exit ${code}: ${(err || out).slice(-500)}`));
      else resolve(out);
    });
    child.stdin.end(stdin);
  });
}

/** Send markdown to a chat as the configured bot. Returns the message id when present. */
export async function sendMarkdown({ chatId, markdown, idempotencyKey }) {
  const args = ['--as', 'bot', 'im', '+messages-send', '--chat-id', chatId, '--markdown', '-'];
  if (idempotencyKey) args.push('--idempotency-key', idempotencyKey.slice(0, 50));
  const out = await runWithStdin(LARK, args, markdown);
  try {
    const parsed = JSON.parse(out);
    return parsed?.data?.message_id || parsed?.message_id || null;
  } catch {
    return null;
  }
}
