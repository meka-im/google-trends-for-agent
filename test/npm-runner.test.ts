import { describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, resolveNpmCommand } from '../scripts/npm-runner.mjs';

describe('resolveNpmCommand', () => {
  it('uses execPath + npm_execpath without shell when npm_execpath is a JS script (including win32)', () => {
    const res = resolveNpmCommand({
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { npm_execpath: 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' },
      existsSync: () => true,
    });
    expect(res).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      prefixArgs: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'],
      shell: false,
    });
  });

  it('resolves sibling npm-cli.js on win32 without shell when npm_execpath is absent', () => {
    const res = resolveNpmCommand({
      platform: 'win32',
      execPath: 'C:\\nodejs\\node.exe',
      env: {},
      existsSync: candidate => candidate.endsWith('npm-cli.js'),
    });
    expect(res.command).toBe('C:\\nodejs\\node.exe');
    expect(res.shell).toBe(false);
    expect(res.prefixArgs).toHaveLength(1);
    expect(res.prefixArgs[0]).toMatch(/node_modules[\\/]+npm[\\/]+bin[\\/]+npm-cli\.js$/);
  });

  it('falls back to npm.cmd with shell on win32 when no JS entrypoint exists', () => {
    const res = resolveNpmCommand({
      platform: 'win32',
      execPath: 'C:\\nodejs\\node.exe',
      env: {},
      existsSync: () => false,
    });
    expect(res).toEqual({ command: 'npm.cmd', prefixArgs: [], shell: true });
  });

  it('uses npm without shell on POSIX when npm_execpath is absent', () => {
    const res = resolveNpmCommand({
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: {},
      existsSync: () => false,
    });
    expect(res).toEqual({ command: 'npm', prefixArgs: [], shell: false });
  });
});

describe('cleanupTempDir', () => {
  it('passes retry options to rm', async () => {
    const rm = vi.fn().mockResolvedValue(undefined);
    const warn = vi.fn();
    await cleanupTempDir('/tmp/gtfa-test', { rm, warn });
    expect(rm).toHaveBeenCalledWith('/tmp/gtfa-test', {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and swallows EBUSY so finally blocks do not mask the primary error', async () => {
    const ebusy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const rm = vi.fn().mockRejectedValue(ebusy);
    const warn = vi.fn();
    await expect((async () => {
      try {
        throw new Error('ETIMEDOUT');
      } finally {
        await cleanupTempDir('/tmp/gtfa-locked', { rm, warn });
      }
    })()).rejects.toThrow('ETIMEDOUT');
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0] ?? '')).toContain('EBUSY');
  });
});
