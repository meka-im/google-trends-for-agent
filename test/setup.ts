import { vi } from 'vitest';
// A missed mock must fail locally instead of reaching any remote server.
vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network is disabled in tests'); }));
// Ambient Apify credentials and shell proxy env vars must not change test results.
delete process.env.APIFY_TOKEN;
for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
  delete process.env[key];
}
