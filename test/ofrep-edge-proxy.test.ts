import { afterEach, describe, expect, it, vi } from 'vitest';

import worker from '../src/index';
import {
  DEFAULT_OFREP_ORIGIN_URL,
  isOfrepEvaluatePath,
  OFREP_EDGE_HEADER,
  OFREP_MAX_EDGE_BODY_BYTES,
} from '../src/ofrep-edge-proxy';
import type { Env } from '../src/types';

function getSetCookies(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get('Set-Cookie');
  return single ? [single] : [];
}

describe('OFREP thin edge pass-through proxy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches bulk and single-key evaluate paths only', () => {
    expect(isOfrepEvaluatePath('/ofrep/v1/evaluate/flags')).toBe(true);
    expect(isOfrepEvaluatePath('/ofrep/v1/evaluate/flags/panel-ai-workspace-cloud-web')).toBe(true);
    expect(isOfrepEvaluatePath('/ofrep/v1/evaluate/flags/ui.mobile-compact-composer')).toBe(true);
    expect(isOfrepEvaluatePath('/ofrep/v1/evaluate/flags/')).toBe(false);
    expect(isOfrepEvaluatePath('/ofrep/v1/evaluate/flags/a/b')).toBe(false);
    expect(isOfrepEvaluatePath('/ofrep/v1/other')).toBe(false);
  });

  it('passes through 200 responses, auth/negotiation headers, Set-Cookie, and strips spoofing headers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        ETag: 'W/"r1-r1-abc"',
        'Cache-Control': 'private, max-age=15',
      });
      headers.append('Set-Cookie', 'ofrep_anon_tk=anon-123; Path=/; HttpOnly; SameSite=Lax');
      headers.append('Set-Cookie', 'xc_session=fresh; Domain=.svc.plus; Path=/; HttpOnly; Secure; SameSite=Lax');
      return new Response(JSON.stringify({ flags: [] }), { status: 200, headers });
    });

    const req = new Request('https://www.svc.plus/ofrep/v1/evaluate/flags', {
      method: 'POST',
      headers: {
        Origin: 'https://xworkmate-cloud.svc.plus',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: 'xc_session=sso-123',
        Authorization: 'Bearer jwt-456',
        'If-None-Match': 'W/"old"',
        'X-Trusted-Role': 'admin',
        'X-Internal-Bypass': 'true',
        'X-Forwarded-User': 'root',
        'X-Forwarded-User-Id': '0',
      },
      body: JSON.stringify({ context: { platform: 'web' } }),
    });

    const res = await worker.fetch(req, {} satisfies Env);

    expect(res.status).toBe(200);
    expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
    expect(res.headers.get('ETag')).toBe('W/"r1-r1-abc"');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=15');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://xworkmate-cloud.svc.plus');
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(getSetCookies(res.headers)).toEqual([
      'ofrep_anon_tk=anon-123; Path=/; HttpOnly; SameSite=Lax',
      'xc_session=fresh; Domain=.svc.plus; Path=/; HttpOnly; Secure; SameSite=Lax',
    ]);

    const forwarded = fetchSpy.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe(`${DEFAULT_OFREP_ORIGIN_URL}/ofrep/v1/evaluate/flags`);
    expect(forwarded.headers.get('Cookie')).toBe('xc_session=sso-123');
    expect(forwarded.headers.get('Authorization')).toBe('Bearer jwt-456');
    expect(forwarded.headers.get('If-None-Match')).toBe('W/"old"');
    expect(forwarded.headers.get('Content-Type')).toBe('application/json');
    expect(forwarded.headers.get('Accept')).toBe('application/json');
    expect(forwarded.headers.get('X-Trusted-Role')).toBeNull();
    expect(forwarded.headers.get('X-Internal-Bypass')).toBeNull();
    expect(forwarded.headers.get('X-Forwarded-User')).toBeNull();
    expect(forwarded.headers.get('X-Forwarded-User-Id')).toBeNull();
  });

  it('passes through If-None-Match -> 304 Not Modified with empty body and ETag', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 304,
        headers: {
          ETag: 'W/"2026.12.28-r1-abc"',
          'Cache-Control': 'private, max-age=30',
        },
      }),
    );

    const req = new Request('https://console.svc.plus/ofrep/v1/evaluate/flags/panel-ai-workspace-cloud-web', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'If-None-Match': 'W/"2026.12.28-r1-abc"',
      },
      body: '{}',
    });

    const res = await worker.fetch(req, { OFREP_ORIGIN_URL: 'https://console.svc.plus' });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('ETag')).toBe('W/"2026.12.28-r1-abc"');
    expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
  });

  it('passes through 429 rate-limit status and Retry-After header', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ errorCode: 'GENERAL', errorDetails: 'Rate limit exceeded' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': '42',
        },
      }),
    );

    const res = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      {},
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
  });

  it('rejects oversized bodies (> 8192 bytes) at the edge with 400 INVALID_CONTEXT without hitting origin', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const oversized = 'x'.repeat(OFREP_MAX_EDGE_BODY_BYTES + 1);

    const res = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pad: oversized }),
      }),
      {},
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      errorCode: 'INVALID_CONTEXT',
      errorDetails: 'Payload exceeds edge limit',
    });
    expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects non-POST/OPTIONS methods with 405 and handles CORS preflight for *.svc.plus', async () => {
    const getRes = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', { method: 'GET' }),
      {},
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('Allow')).toBe('POST, OPTIONS');

    const preflightAllowed = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', {
        method: 'OPTIONS',
        headers: { Origin: 'https://xworkmate-cloud.svc.plus' },
      }),
      {},
    );
    expect(preflightAllowed.status).toBe(204);
    expect(preflightAllowed.headers.get('Access-Control-Allow-Origin')).toBe('https://xworkmate-cloud.svc.plus');
    expect(preflightAllowed.headers.get('Access-Control-Allow-Credentials')).toBe('true');

    const preflightDisallowed = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' },
      }),
      {},
    );
    expect(preflightDisallowed.status).toBe(204);
    expect(preflightDisallowed.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('rejects non-HTTPS OFREP_ORIGIN_URL with 500 JSON error', async () => {
    const res = await worker.fetch(
      new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { OFREP_ORIGIN_URL: 'http://insecure.example.invalid' },
    );
    expect(res.status).toBe(500);
    expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
  });

  it('preserves 400, 401, and 404 upstream responses faithfully', async () => {
    for (const status of [400, 401, 404]) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ errorCode: 'TEST', status }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const res = await worker.fetch(
        new Request('https://accounts.svc.plus/ofrep/v1/evaluate/flags/ops.secret', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
        {},
      );
      expect(res.status).toBe(status);
      expect(res.headers.get(OFREP_EDGE_HEADER)).toBe('pass-through');
    }
  });
});
