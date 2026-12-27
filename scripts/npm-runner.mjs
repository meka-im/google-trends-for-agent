import { existsSync as fsExistsSync } from 'node:fs';
import { rm as fsRm } from 'node:fs/promises';
import path from 'node:path';

const JS_ENTRYPOINT_RE = /\.[cm]?js$/i;

/**
 * Resolve `npm` invocation so Windows avoids `cmd.exe` (`shell: true`, Node 24
 * DEP0190) and orphan `node.exe` processes holding temp directory locks on timeout.
 */
export function resolveNpmCommand({
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  existsSync = fsExistsSync,
} = {}) {
  const npmExecPath = typeof env.npm_execpath === 'string' ? env.npm_execpath.trim() : '';
  if (npmExecPath && JS_ENTRYPOINT_RE.test(npmExecPath) && existsSync(npmExecPath)) {
    return { command: execPath, prefixArgs: [npmExecPath], shell: false };
  }
  if (platform === 'win32') {
    const pathApi = execPath.includes('\\') ? path.win32 : path;
    const siblingCli = pathApi.join(pathApi.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(siblingCli)) {
      return { command: execPath, prefixArgs: [siblingCli], shell: false };
    }
    return { command: 'npm.cmd', prefixArgs: [], shell: true };
  }
  return { command: 'npm', prefixArgs: [], shell: false };
}

/**
 * Remove a temporary directory with Windows-friendly retries and never throw,
 * so `finally` blocks cannot mask the real primary error (such as ETIMEDOUT).
 */
export async function cleanupTempDir(
  dir,
  { rm = fsRm, warn = message => console.warn(message) } = {},
) {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    const detail = error instanceof Error ? `${error.code ? `${error.code}: ` : ''}${error.message}` : String(error);
    warn(`Warning: failed to remove temp dir ${dir} (${detail})`);
  }
}
