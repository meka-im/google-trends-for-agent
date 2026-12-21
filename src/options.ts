import { TRENDING_GEOS } from './geos.js';
import { CATALOG_ANCHOR_TERMS } from './baseline-catalog.js';

/** `local` sends Google requests from this machine; the Actor routes relay them through Apify. */
export type EgressMode = 'local' | 'actor-public' | 'actor-own';
/** Every supported egress value, in display order. */
export const EGRESS_MODES = ['local', 'actor-public', 'actor-own'] as const;

/** Why a stored egress value differs from the supported modes. */
export type EgressNotice = 'renamed' | 'unknown';

export interface ResolvedEgress {
  egress: EgressMode;
  /** Set when an old or unrecognized saved value was migrated. */
  notice?: EgressNotice;
}

/** Resolve a saved egress value; `apify` was renamed to `actor-own`. */
export function resolveEgress(value: unknown): ResolvedEgress {
  const raw = String(value ?? '').trim();
  if (!raw) return { egress: 'local' };
  if (raw === 'local' || raw === 'actor-public' || raw === 'actor-own') return { egress: raw };
  if (raw === 'apify') return { egress: 'actor-own', notice: 'renamed' };
  return { egress: 'local', notice: 'unknown' };
}

/** The Actor this package ships; the plugin deploys or selects this name. */
export const GTFA_ACTOR_NAME = 'google-trends-for-agent';
/** Public Store Actor API id (username~name, as Apify returns it). */
export const GTFA_PUBLIC_ACTOR_ID = 'meka.im~google-trends-for-agent';
/** Human-readable public Actor id. */
export const GTFA_PUBLIC_ACTOR_LABEL = 'meka.im/google-trends-for-agent';
/** Open-source repository; also the Git source used for one-click and manual deploys. */
export const GTFA_SOURCE_URL = 'https://github.com/meka-im/google-trends-for-agent';
/** Apify affiliate/referral attribution ID used on eligible browser links. */
export const APIFY_REFERRAL_ID = 'meka';

const REFERRAL_HOSTNAMES = new Set([
  'apify.com',
  'www.apify.com',
  'console.apify.com',
]);

/**
 * Append Apify referral attribution (`fpr`) to eligible Apify browser URLs
 * without disturbing existing query parameters, hash fragments, OAuth device
 * verification pages, MCP endpoints, API endpoints, docs, or third-party links.
 */
export function apifyReferralUrl(
  href: string,
  referralId: string = APIFY_REFERRAL_ID,
): string {
  const trimmed = referralId.trim();
  if (!trimmed) return href;
  try {
    const url = new URL(href);
    const hostname = url.hostname.toLowerCase();
    if (!REFERRAL_HOSTNAMES.has(hostname)) return href;
    if (hostname === 'console.apify.com' && url.pathname.startsWith('/authorize/device')) return href;
    url.searchParams.set('fpr', trimmed);
    return url.toString();
  } catch {
    return href;
  }
}

/** Apify Store page for the published public Actor. */
export const GTFA_STORE_URL = apifyReferralUrl('https://apify.com/meka.im/google-trends-for-agent');
/** Git repository the one-click deploy and the manual Git-repo deploy build from. */
export const GTFA_ACTOR_GIT_URL = 'https://github.com/meka-im/google-trends-for-agent';

/**
 * Apify sign-up facts, checked 2026-11-12:
 * - https://apify.com/pricing — Free is $0 and includes $5 of platform usage per
 *   month; Starter is $19/mo. On-platform residential proxy is available to Free
 *   users, so the Actor path works without a paid plan.
 * - https://docs.apify.com/academy/expert-scraping-with-apify/solutions/rotating-proxies
 *   — "All users have access to the BUYPROXIES94952, GOOGLE_SERP and RESIDENTIAL
 *   groups. Free users cannot access the proxy from outside the Apify platform."
 * - Sign-up: https://console.apify.com/sign-up
 */
export const APIFY_SIGNUP_URL = apifyReferralUrl('https://console.apify.com/sign-up');
export const APIFY_PRICING_URL = apifyReferralUrl('https://apify.com/pricing');
export const APIFY_FREE_MONTHLY_CREDIT_USD = 5;

/** Built-in calibration anchor terms, shared by the host and the browser form without importing baselines. */
export const BUILTIN_ANCHOR_TERMS = CATALOG_ANCHOR_TERMS;

/** Empty geo means Worldwide in Google Trends Explore. */
export const WORLDWIDE_GEO = '';
/** Explore geos supported by the existing Trending Now list; Worldwide is included as ''. */
export const GEO_CODES: readonly string[] = [WORLDWIDE_GEO, ...TRENDING_GEOS.map(geo => geo.code)];
export const DEFAULT_GEO = 'US';

const geoSet = new Set<string>(GEO_CODES);

/** Normalize a Trending/Explore geo against the shared list; '' is Worldwide. */
export function normalizeGeo(value: string | null | undefined): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!geoSet.has(code)) throw new Error('geo must be empty (Worldwide) or a supported Google Trends country code');
  return code;
}

export function isGeo(value: unknown): value is string {
  return typeof value === 'string' && geoSet.has(value);
}

const displayNames = new Map<string, Intl.DisplayNames>();

/** Localized region name from Intl.DisplayNames, with the code as a safe fallback. */
export function regionName(code: string, locale = 'en'): string {
  if (!code) return '';
  let names = displayNames.get(locale);
  if (!names) {
    try { names = new Intl.DisplayNames([locale], { type: 'region' }); }
    catch { names = new Intl.DisplayNames(['en'], { type: 'region' }); }
    displayNames.set(locale, names);
  }
  try { return names.of(code) ?? code; }
  catch { return code; }
}

/** "United States (US)" style label used by country and geo selects. */
export function regionLabel(code: string, locale = 'en'): string {
  return code ? `${regionName(code, locale)} (${code})` : '';
}
