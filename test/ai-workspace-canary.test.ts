import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bucketTenantId,
  CANARY_KV_PERCENT_KEY,
  CANARY_OVERRIDE_AUTH_HEADER,
  CANARY_OVERRIDE_HEADER,
  COHORT_COOKIE_NAME,
  COHORT_HEADER_NAME,
  DEFAULT_FRAME_ANCESTORS_CSP,
  GFEATURE_COHORT_HEADER,
  parsePercent,
  resolveAiWorkspaceCohort,
  timingSafeEqualStrings,
} from '../src/ai-workspace-canary';
import worker from '../src/index';
import type { Env } from '../src/types';

const TEST_OVERRIDE_SECRET = 'unit-test-override-secret';

function getSetCookies(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get('Set-Cookie');
  return single ? [single] : [];
}

function mockUpstream(
  body = 'ok',
  headers: Record<string, string | string[]> = {},
  status = 200,
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) {
        for (const item of v) respHeaders.append(k, item);
      } else {
        respHeaders.set(k, v);
      }
    }
    return new Response(body, { status, headers: respHeaders });
  });
}

describe('AI Workspace edge canary bucketing & cohort routing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to 0% canary (stable) and sets sticky xc_aiws_cohort cookie', async () => {
    const spy = mockUpstream('hello', {
      'Content-Security-Policy': DEFAULT_FRAME_ANCESTORS_CSP,
    });

    const req = new Request('https://xworkmate-remote-desktop.svc.plus/', {
      headers: {
        'X-Tenant-Id': 'tenant-alpha',
        Cookie: 'xc_session=sso-tok-123',
      },
    });
    const res = await worker.fetch(req, {} satisfies Env);

    expect(res.status).toBe(200);
    expect(res.headers.get(COHORT_HEADER_NAME)).toBe('stable');
    expect(res.headers.get('Content-Security-Policy')).toBe(DEFAULT_FRAME_ANCESTORS_CSP);
    expect(getSetCookies(res.headers)).toContain(
      `${COHORT_COOKIE_NAME}=stable; Domain=.svc.plus; Path=/; Secure; SameSite=Lax`,
    );

    const forwarded = spy.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe('https://xworkmate-remote-desktop.svc.plus/');
    expect(forwarded.headers.get(COHORT_HEADER_NAME)).toBe('stable');
    expect(forwarded.headers.get('Cookie')).toBe('xc_session=sso-tok-123');
  });

  it('strips untrusted X-Canary-Override, X-Internal-Canary-Auth, X-GFeature-Cohort, and X-XWorkmate-Cohort headers', async () => {
    const spy = mockUpstream('ok');
    const req = new Request('https://xworkmate-remote-desktop.svc.plus/api/v1/health', {
      headers: {
        [CANARY_OVERRIDE_HEADER]: 'canary',
        [CANARY_OVERRIDE_AUTH_HEADER]: 'wrong-secret',
        [GFEATURE_COHORT_HEADER]: 'canary; injected=1',
        [COHORT_HEADER_NAME]: 'canary',
        'X-Tenant-Id': 'tenant-untrusted',
      },
    });

    const res = await worker.fetch(req, {
      AIWS_CANARY_OVERRIDE_SECRET: TEST_OVERRIDE_SECRET,
      AIWS_CANARY_PERCENT: '0',
    });

    expect(res.headers.get(COHORT_HEADER_NAME)).toBe('stable');
    const forwarded = spy.mock.calls[0][0] as Request;
    expect(forwarded.headers.get(CANARY_OVERRIDE_HEADER)).toBeNull();
    expect(forwarded.headers.get(CANARY_OVERRIDE_AUTH_HEADER)).toBeNull();
    expect(forwarded.headers.get(GFEATURE_COHORT_HEADER)).toBeNull();
    expect(forwarded.headers.get(COHORT_HEADER_NAME)).toBe('stable');
  });

  it('ignores X-Canary-Override when AIWS_CANARY_OVERRIDE_SECRET is unset', async () => {
    const req = new Request('https://xworkmate-remote-desktop.svc.plus/', {
      headers: {
        [CANARY_OVERRIDE_HEADER]: 'canary',
        [CANARY_OVERRIDE_AUTH_HEADER]: TEST_OVERRIDE_SECRET,
      },
    });
    const resolved = await resolveAiWorkspaceCohort(req, {});
    expect(resolved.cohort).toBe('stable');
    expect(resolved.source).toBe('bucket');
  });

  it('honors authenticated X-Canary-Override above GFeature, cookie, and bucket without overwriting sticky cookie', async () => {
    const spy = mockUpstream('ok');
    const req = new Request('https://xworkmate-remote-desktop.svc.plus/', {
      headers: {
        [CANARY_OVERRIDE_HEADER]: 'canary',
        [CANARY_OVERRIDE_AUTH_HEADER]: TEST_OVERRIDE_SECRET,
        [GFEATURE_COHORT_HEADER]: 'stable',
        Cookie: `${COHORT_COOKIE_NAME}=stable; xc_session=sess-1`,
      },
    });

    const res = await worker.fetch(req, {
      AIWS_CANARY_OVERRIDE_SECRET: TEST_OVERRIDE_SECRET,
      AIWS_CANARY_PERCENT: '0',
    });

    expect(res.headers.get(COHORT_HEADER_NAME)).toBe('canary');
    // One-shot override must not clobber the user's sticky cookie.
    expect(getSetCookies(res.headers)).toEqual([]);
    const forwarded = spy.mock.calls[0][0] as Request;
    expect(forwarded.headers.get(COHORT_HEADER_NAME)).toBe('canary');
    expect(forwarded.headers.get(CANARY_OVERRIDE_HEADER)).toBeNull();
    expect(forwarded.headers.get(CANARY_OVERRIDE_AUTH_HEADER)).toBeNull();
    expect(forwarded.headers.get('Cookie')).toBe(`${COHORT_COOKIE_NAME}=stable; xc_session=sess-1`);
  });

  it('prioritizes sanitized X-GFeature-Cohort above sticky cookie and percentage bucketing', async () => {
    const req = new Request('https://xworkmate-remote-desktop.svc.plus/', {
      headers: {
        [GFEATURE_COHORT_HEADER]: '  CANARY  ',
        Cookie: `${COHORT_COOKIE_NAME}=stable`,
      },
    });
    const resolved = await resolveAiWorkspaceCohort(req, { AIWS_CANARY_PERCENT: '0' });
    expect(resolved.cohort).toBe('canary');
    expect(resolved.source).toBe('gfeature');
  });

  it('honors sticky xc_aiws_cohort cookie over percentage bucketing and avoids redundant Set-Cookie', async () => {
    const spy = mockUpstream('ok');
    const req = new Request('https://xworkmate-remote-desktop.svc.plus/', {
      headers: {
        Cookie: `xc_session=sess-2; ${COHORT_COOKIE_NAME}=canary`,
        'X-Tenant-Id': 'tenant-would-bucket-stable',
      },
    });
    const res = await worker.fetch(req, { AIWS_CANARY_PERCENT: '0' });

    expect(res.headers.get(COHORT_HEADER_NAME)).toBe('canary');
    expect(getSetCookies(res.headers)).toEqual([]);
    const forwarded = spy.mock.calls[0][0] as Request;
    expect(forwarded.headers.get(COHORT_HEADER_NAME)).toBe('canary');
  });

  it('buckets deterministically on tenantId using SHA-256 and supports KV override', async () => {
    expect(parsePercent(undefined)).toBe(0);
    expect(parsePercent('not-a-number')).toBe(0);
    expect(parsePercent('-5')).toBe(0);
    expect(parsePercent('150')).toBe(100);

    const first = await bucketTenantId('acme-tenant', 50);
    const second = await bucketTenantId('acme-tenant', 50);
    expect(first).toBe(second);

    let canaryCount = 0;
    for (let i = 0; i < 200; i += 1) {
      if ((await bucketTenantId(`tenant-${i}`, 50)) === 'canary') canaryCount += 1;
    }
    expect(canaryCount).toBeGreaterThan(60);
    expect(canaryCount).toBeLessThan(140);

    expect(await bucketTenantId('', 50)).toBe('stable');
    expect(await bucketTenantId('', 100)).toBe('canary');
    expect(await bucketTenantId('any-tenant', 0)).toBe('stable');

    const kvGet = vi.fn(async (key: string) => (key === CANARY_KV_PERCENT_KEY ? '100' : null));
    const resolved = await resolveAiWorkspaceCohort(
      new Request('https://xworkmate-remote-desktop.svc.plus/', {
        headers: { 'X-Tenant-Id': 'tenant-kv' },
      }),
      { AIWS_CANARY_PERCENT: '0', AIWS_CANARY_KV: { get: kvGet } },
    );
    expect(kvGet).toHaveBeenCalledWith(CANARY_KV_PERCENT_KEY);
    expect(resolved.cohort).toBe('canary');
    expect(resolved.source).toBe('bucket');
  });

  it('preserves frame-ancestors CSP, strips X-Frame-Options DENY/SAMEORIGIN, and preserves all SSO Set-Cookies', async () => {
    mockUpstream('ok', {
      'Content-Security-Policy': "default-src 'self'",
      'X-Frame-Options': 'DENY',
      'Set-Cookie': [
        'xc_session=fresh-sso; Domain=.svc.plus; Path=/; HttpOnly; Secure; SameSite=Lax',
        'xc_pref=dark; Domain=.svc.plus; Path=/; Secure; SameSite=Lax',
      ],
    });

    const res = await worker.fetch(
      new Request('https://xworkmate-remote-desktop.svc.plus/'),
      {},
    );

    expect(res.headers.get('Content-Security-Policy')).toBe(
      `default-src 'self'; ${DEFAULT_FRAME_ANCESTORS_CSP}`,
    );
    expect(res.headers.get('X-Frame-Options')).toBeNull();
    expect(getSetCookies(res.headers)).toEqual([
      'xc_session=fresh-sso; Domain=.svc.plus; Path=/; HttpOnly; Secure; SameSite=Lax',
      'xc_pref=dark; Domain=.svc.plus; Path=/; Secure; SameSite=Lax',
      `${COHORT_COOKIE_NAME}=stable; Domain=.svc.plus; Path=/; Secure; SameSite=Lax`,
    ]);
  });

  it('rejects invalid non-HTTPS AIWS_ORIGIN with 500 JSON error', async () => {
    const res = await worker.fetch(
      new Request('https://xworkmate-remote-desktop.svc.plus/'),
      { AIWS_ORIGIN: 'http://insecure.example.invalid' },
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('Content-Type')).toContain('application/json');
  });

  it('compares override secrets in constant time', () => {
    expect(timingSafeEqualStrings('abc', 'abc')).toBe(true);
    expect(timingSafeEqualStrings('abc', 'abd')).toBe(false);
    expect(timingSafeEqualStrings('abc', 'abcd')).toBe(false);
  });
});
