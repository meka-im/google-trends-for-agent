import { describe, expect, it } from 'vitest';
import {
  APIFY_PRICING_URL,
  APIFY_REFERRAL_ID,
  APIFY_SIGNUP_URL,
  GTFA_STORE_URL,
  apifyReferralUrl,
} from '../src/options.js';

describe('Apify referral attribution', () => {
  it('appends ?fpr=meka to user-facing Apify URL constants', () => {
    expect(APIFY_REFERRAL_ID).toBe('meka');
    expect(GTFA_STORE_URL).toBe('https://apify.com/meka.im/google-trends-for-agent?fpr=meka');
    expect(APIFY_SIGNUP_URL).toBe('https://console.apify.com/sign-up?fpr=meka');
    expect(APIFY_PRICING_URL).toBe('https://apify.com/pricing?fpr=meka');
  });

  it('appends fpr only to eligible Apify browser domains and preserves query/hash', () => {
    expect(apifyReferralUrl('https://apify.com/meka.im'))
      .toBe('https://apify.com/meka.im?fpr=meka');
    expect(apifyReferralUrl('https://www.apify.com/pricing'))
      .toBe('https://www.apify.com/pricing?fpr=meka');
    expect(apifyReferralUrl('https://console.apify.com/sign-up'))
      .toBe('https://console.apify.com/sign-up?fpr=meka');
    expect(apifyReferralUrl('https://APIFY.COM/meka.im/google-trends-for-agent?ref=readme#pricing'))
      .toBe('https://apify.com/meka.im/google-trends-for-agent?ref=readme&fpr=meka#pricing');
    expect(apifyReferralUrl('https://apify.com/pricing', ' custom-partner '))
      .toBe('https://apify.com/pricing?fpr=custom-partner');
  });

  it('leaves protocol, API, OAuth device, docs, third-party, and invalid URLs untouched', () => {
    const untouched = [
      'https://mcp.apify.com?tools=meka.im/google-trends-for-agent',
      'https://api.apify.com/v2/acts',
      'https://console-backend.apify.com',
      'https://docs.apify.com/academy/expert-scraping-with-apify/solutions/rotating-proxies',
      'https://console.apify.com/authorize/device',
      'https://console.apify.com/authorize/device?code=ABCD',
      'https://github.com/meka-im/google-trends-for-agent',
      '/settings/integrations',
      'not a url',
    ];
    for (const url of untouched) {
      expect(apifyReferralUrl(url)).toBe(url);
    }
    expect(apifyReferralUrl('https://apify.com/pricing', '')).toBe('https://apify.com/pricing');
    expect(apifyReferralUrl('https://apify.com/pricing', '   ')).toBe('https://apify.com/pricing');
  });
});
