import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveNpmCommand } from './npm-runner.mjs';

// Pre-existing upstream transitive advisories via:
// - apify -> @crawlee/utils -> cheerio -> cheerio-select@2.1.0 -> css-what@6.2.2
// - apify -> @crawlee/utils -> cheerio@1.0.0-rc.12 -> parse5@7.3.0 (also dev jsdom@26.1.0).
// - apify -> @crawlee/utils -> cheerio@1.0.0-rc.12 -> domutils@3.2.2 (unused at runtime;
//   domutils@4.1.x is ESM-only with engines.node >= 20.19.0, risking Node 20 / CJS breakage if overridden).
// gtfa never imports cheerio, parse5, or domutils at runtime. Even apify@4.0.0 / @crawlee/utils@4.0.2 /
// cheerio@1.2.0 still depend on parse5@^7.3.0, and parse5@8.1.1 dropped CJS exports (ESM-only),
// risking ERR_REQUIRE_ESM on Node 20 if overridden.
export const ALLOWLISTED_GHSAS = new Set([
  'GHSA-4x64-245j-54h4',
  'GHSA-2xp8-p559-r942',
  'GHSA-9j36-46c5-8qff',
  'GHSA-wp8c-jm64-5g84',
  // domutils@3.2.2 (via unused apify -> @crawlee/utils -> cheerio@1.0.0-rc.12)
  'GHSA-42h4-gpjh-8xhf',
  'GHSA-67qx-9g9r-35qr',
  'GHSA-qx47-vpjg-465w',
  'GHSA-f3vc-4w2g-4762',
  'GHSA-5pwf-qwq7-cwxj',
  'GHSA-pvqx-4ghw-x6gp',
]);

function extractAdvisoryId(via) {
  if (typeof via.url === 'string') {
    const match = via.url.match(/^https:\/\/github\.com\/advisories\/(GHSA-[a-z0-9-]+)$/i);
    if (match) return match[1];
  }
  return String(via.source ?? via.name ?? 'unknown');
}

/**
 * Runs `npm audit --json` and fails closed unless all reported root advisories
 * are in `ALLOWLISTED_GHSAS`.
 */
export function runAuditCheck({ cwd = process.cwd(), omitDev = false } = {}) {
  const npm = resolveNpmCommand();
  const args = [...npm.prefixArgs, 'audit', ...(omitDev ? ['--omit=dev'] : []), '--audit-level=low', '--json'];
  const result = spawnSync(npm.command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...(npm.shell ? { shell: true } : {}),
  });

  if (result.error) {
    throw result.error;
  }

  const raw = (result.stdout ?? '').trim();
  if (!raw) {
    const stderr = (result.stderr ?? '').trim();
    throw new Error(`npm audit --json produced empty stdout${stderr ? `: ${stderr}` : ''}`);
  }

  let audit;
  try {
    audit = JSON.parse(raw);
  } catch (error) {
    throw new Error(`npm audit --json produced invalid JSON: ${error.message}`);
  }

  if (!audit || typeof audit !== 'object' || audit.error) {
    throw new Error(`npm audit failed: ${JSON.stringify(audit?.error ?? 'invalid audit payload')}`);
  }

  const total = audit.metadata?.vulnerabilities?.total;
  if (typeof total !== 'number' || !audit.vulnerabilities || typeof audit.vulnerabilities !== 'object') {
    throw new Error('npm audit output missing expected vulnerabilities schema');
  }

  const rootAdvisories = [];
  for (const vuln of Object.values(audit.vulnerabilities)) {
    for (const via of vuln?.via ?? []) {
      if (via && typeof via === 'object') {
        rootAdvisories.push({
          id: extractAdvisoryId(via),
          name: via.name ?? vuln?.name ?? 'unknown',
          severity: via.severity ?? vuln?.severity ?? 'unknown',
          title: via.title ?? 'unknown',
          url: via.url ?? '',
        });
      }
    }
  }

  if ((total > 0 || Object.keys(audit.vulnerabilities).length > 0) && rootAdvisories.length === 0) {
    throw new Error(`npm audit reported ${total} vulnerabilities but extracted 0 root object advisories`);
  }

  const allowlistedSet = new Set();
  const unallowed = [];
  for (const advisory of rootAdvisories) {
    if (ALLOWLISTED_GHSAS.has(advisory.id)) {
      allowlistedSet.add(advisory.id);
    } else {
      unallowed.push(advisory);
    }
  }

  if (unallowed.length > 0) {
    const details = unallowed
      .map((a) => `${a.name} [${a.severity}] ${a.id}: ${a.title}${a.url ? ` (${a.url})` : ''}`)
      .join('; ');
    throw new Error(`Unallowed npm audit advisories: ${details}`);
  }

  return {
    total,
    allowlisted: [...allowlistedSet],
    unallowed: [],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const summary = runAuditCheck({ omitDev: process.argv.includes('--omit=dev') });
    console.log(JSON.stringify({ ok: true, total: summary.total, allowlisted: summary.allowlisted }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
