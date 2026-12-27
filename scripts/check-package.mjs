import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAuditCheck } from './check-audit.mjs';
import { cleanupTempDir, resolveNpmCommand } from './npm-runner.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const npm = resolveNpmCommand();
const temporary = await mkdtemp(join(tmpdir(), 'gtfa-package-'));
const run = (command, args, cwd = temporary, shell = false) => execFileSync(command, args, {
  cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 16 * 1024 * 1024,
  ...(shell ? { shell: true } : {}),
});
const runNpm = (args, cwd = temporary) => run(npm.command, [...npm.prefixArgs, ...args], cwd, npm.shell);
try {
  const [packed] = JSON.parse(runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], root));
  const paths = new Set(packed.files.map(file => file.path));
  for (const path of ['dist/index.js', 'dist/cli.js', 'dist/mcp-bin.js', 'dist/actor.js', 'dist/dsh-client.js', 'dsh/skill.md', 'icon.svg', '.actor/README.md',
    'locale/en.json', 'locale/zh.json', 'README.md', 'README.zh-CN.md', 'README.ja.md']) assert.ok(paths.has(path), `Missing package file: ${path}`);
  const hasBundled = name => [...paths].some(p => p === `${name}/package.json` || p.endsWith(`/${name}/package.json`));
  for (const required of ['apify', 'apify-client', '@crawlee/core', 'minimatch']) {
    assert.ok(hasBundled(required), `Missing bundled runtime package: ${required}`);
  }
  for (const forbidden of ['basic-ftp', 'vitest', 'typescript']) {
    assert.ok(!hasBundled(forbidden), `Forbidden package found in tarball: ${forbidden}`);
  }
  await writeFile(join(temporary, 'package.json'), JSON.stringify({ name: 'gtfa-consumer-check', private: true, type: 'module' }));
  runNpm(['install', '--prefer-offline', '--ignore-scripts', '--omit=dev', '--no-fund', '--no-audit', join(temporary, packed.filename)]);
  const installed = join(temporary, 'node_modules', 'google-trends-for-agent');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bundleDependencies, ['apify']);
  const bundledMinimatch = JSON.parse(await readFile(join(installed, 'node_modules', 'minimatch', 'package.json'), 'utf8'));
  assert.ok(Number(bundledMinimatch.version.split('.')[0]) >= 11, `Expected minimatch >= 11, got ${bundledMinimatch.version}`);
  for (const [language, document] of [['en', 'README.md'], ['zh', 'README.zh-CN.md']]) {
    const locale = JSON.parse(await readFile(join(installed, 'locale', `${language}.json`), 'utf8'));
    assert.equal(locale.meta.detail, document);
    assert.ok((await readFile(join(installed, document), 'utf8')).length > 100);
  }
  const version = JSON.parse(run(process.execPath, [join(installed, 'dist/cli.js'), '--version']));
  assert.equal(version.version, manifest.version);
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const library = await import('google-trends-for-agent');
    assert.equal(typeof library.TrendsClient, 'function');
    assert.equal(typeof library.apply, 'function');
    assert.equal(library.name, 'gtfa');
  `]);
  const auditSummary = runAuditCheck({ cwd: temporary, omitDev: true });
  assert.equal(auditSummary.unallowed.length, 0);
  console.log(JSON.stringify({ version: manifest.version, packedBytes: packed.size,
    installedExports: true, localizedDocuments: true, consumerVulnerabilities: 0,
    allowlistedAdvisories: auditSummary.allowlisted }));
} finally {
  await cleanupTempDir(temporary);
}
