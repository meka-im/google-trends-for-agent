import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const locks = new Map<string, Promise<unknown>>();

/** Serialize read-modify-write cycles on one state file within this process. */
export async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try { return await run; }
  finally { if (locks.get(key) === tail) locks.delete(key); }
}

/** Write JSON through a private temp file and rename so readers never see a partial file. */
export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

const SECRET_ENV_NAMES = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'APIFY_TOKEN'];
const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\bapify_api_[A-Za-z0-9_-]+/g,
  /\bgh[pousr]_[A-Za-z0-9]{10,}/g,
  /\b(?:DEEPSEEK|OPENAI|GITHUB|APIFY)_[A-Z_]*(?:KEY|TOKEN)\b(?:\s*[=:]\s*\S+)?/g,
  /([?&](?:token|api_?key|key|access_token)=)[^&\s]+/gi,
];

/** Return a message safe to show in the UI: no secrets, no stack frames, bounded length. */
export function safeErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  let message = error.message.split('\n')[0]!.replace(/\s+at\s+\S+\s+\(.*$/, '');
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name]?.trim();
    if (value && value.length >= 4) message = message.split(value).join('[redacted]');
  }
  for (const pattern of SECRET_PATTERNS) message = message.replace(pattern, (_m, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  message = message.trim().slice(0, 200);
  return message || fallback;
}
