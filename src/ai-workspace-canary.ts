import type { Env } from './types';

export type CanaryCohort = 'stable' | 'canary';
export type CohortSource = 'override' | 'gfeature' | 'cookie' | 'bucket';

export const DEFAULT_AIWS_ORIGIN = 'https://xworkmate-remote-desktop.svc.plus';
export const COHORT_COOKIE_NAME = 'xc_aiws_cohort';
export const COHORT_COOKIE_DOMAIN = '.svc.plus';
export const COHORT_HEADER_NAME = 'X-XWorkmate-Cohort';
export const CANARY_OVERRIDE_HEADER = 'X-Canary-Override';
export const CANARY_OVERRIDE_AUTH_HEADER = 'X-Internal-Canary-Auth';
export const GFEATURE_COHORT_HEADER = 'X-GFeature-Cohort';
export const TENANT_ID_HEADER = 'X-Tenant-Id';
export const TENANT_ID_COOKIE = 'xc_tenant_id';
export const CANARY_KV_PERCENT_KEY = 'aiws_canary_percent';
export const DEFAULT_FRAME_ANCESTORS_CSP =
  "frame-ancestors 'self' https://console.svc.plus https://xworkmate.svc.plus";

const HOP_BY_HOP_HEADERS = ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding'];
const UNTRUSTED_COHORT_HEADERS = [
  CANARY_OVERRIDE_HEADER.toLowerCase(),
  CANARY_OVERRIDE_AUTH_HEADER.toLowerCase(),
  GFEATURE_COHORT_HEADER.toLowerCase(),
  COHORT_HEADER_NAME.toLowerCase(),
];

export interface CohortResolution {
  cohort: CanaryCohort;
  source: CohortSource;
  cookieCohort: CanaryCohort | undefined;
  percent: number;
}

export function parseCohort(value: string | null | undefined): CanaryCohort | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'stable' || normalized === 'canary') return normalized;
  return undefined;
}

export function parseCookieValue(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim();
      return value || undefined;
    }
  }
  return undefined;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function parsePercent(raw: string | null | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(100, parsed));
}

export async function resolveCanaryPercent(env: Env): Promise<number> {
  if (env.AIWS_CANARY_KV) {
    try {
      const kvValue = await env.AIWS_CANARY_KV.get(CANARY_KV_PERCENT_KEY);
      if (kvValue !== null && kvValue !== undefined && kvValue.trim() !== '') {
        return parsePercent(kvValue);
      }
    } catch {
      // Fall back to env var (default 0%) if KV read fails transiently.
    }
  }
  return parsePercent(env.AIWS_CANARY_PERCENT);
}

export async function bucketTenantId(tenantId: string, percent: number): Promise<CanaryCohort> {
  if (percent <= 0) return 'stable';
  if (percent >= 100) return 'canary';
  if (!tenantId) return 'stable';
  const data = new TextEncoder().encode(`aiws-canary:${tenantId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const bucket =
    (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 100;
  return bucket < percent ? 'canary' : 'stable';
}

function resolveTenantId(request: Request): string {
  const fromHeader = request.headers.get(TENANT_ID_HEADER)?.trim();
  if (fromHeader && /^[a-zA-Z0-9._:@-]{1,128}$/.test(fromHeader)) {
    return fromHeader;
  }
  const fromCookie = parseCookieValue(request.headers.get('Cookie'), TENANT_ID_COOKIE);
  if (fromCookie && /^[a-zA-Z0-9._:@-]{1,128}$/.test(fromCookie)) {
    return fromCookie;
  }
  return '';
}

export async function resolveAiWorkspaceCohort(
  request: Request,
  env: Env,
): Promise<CohortResolution> {
  const cookieCohort = parseCohort(parseCookieValue(request.headers.get('Cookie'), COHORT_COOKIE_NAME));
  const percent = await resolveCanaryPercent(env);

  // Priority 1: Authenticated/signed internal X-Canary-Override header.
  const configuredSecret = env.AIWS_CANARY_OVERRIDE_SECRET?.trim();
  const providedSecret = request.headers.get(CANARY_OVERRIDE_AUTH_HEADER)?.trim();
  const overrideCohort = parseCohort(request.headers.get(CANARY_OVERRIDE_HEADER));
  if (
    configuredSecret &&
    providedSecret &&
    overrideCohort &&
    timingSafeEqualStrings(configuredSecret, providedSecret)
  ) {
    return { cohort: overrideCohort, source: 'override', cookieCohort, percent };
  }

  // Priority 2: Sanitized Observability GFeature forwarded cohort header.
  const gfeatureCohort = parseCohort(request.headers.get(GFEATURE_COHORT_HEADER));
  if (gfeatureCohort) {
    return { cohort: gfeatureCohort, source: 'gfeature', cookieCohort, percent };
  }

  // Priority 3: Sticky cookie xc_aiws_cohort.
  if (cookieCohort) {
    return { cohort: cookieCohort, source: 'cookie', cookieCohort, percent };
  }

  // Priority 4: Deterministic SHA-256 percentage bucketing on tenantId (default 0% canary).
  const tenantId = resolveTenantId(request);
  const bucketCohort = await bucketTenantId(tenantId, percent);
  return { cohort: bucketCohort, source: 'bucket', cookieCohort, percent };
}

export function resolveAiWorkspaceOrigin(env: Env): URL | undefined {
  const configured = env.AIWS_ORIGIN?.trim() || DEFAULT_AIWS_ORIGIN;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function isAiWorkspaceHost(hostname: string, env: Env): boolean {
  const origin = resolveAiWorkspaceOrigin(env);
  const expectedHost = (origin?.hostname || new URL(DEFAULT_AIWS_ORIGIN).hostname).toLowerCase();
  const normalized = hostname.toLowerCase();
  if (normalized === expectedHost) return true;
  // Also match default host when AIWS_ORIGIN points at a custom origin alias.
  return env.AIWS_ORIGIN ? normalized === new URL(DEFAULT_AIWS_ORIGIN).hostname.toLowerCase() : false;
}

function buildStickyCookieHeader(cohort: CanaryCohort): string {
  return `${COHORT_COOKIE_NAME}=${cohort}; Domain=${COHORT_COOKIE_DOMAIN}; Path=/; Secure; SameSite=Lax`;
}

function ensureFrameAncestorsCsp(headers: Headers): void {
  const existing = headers.get('Content-Security-Policy');
  if (!existing) {
    headers.set('Content-Security-Policy', DEFAULT_FRAME_ANCESTORS_CSP);
  } else if (!existing.toLowerCase().includes('frame-ancestors')) {
    headers.set('Content-Security-Policy', `${existing}; ${DEFAULT_FRAME_ANCESTORS_CSP}`);
  }
  const xfo = headers.get('X-Frame-Options')?.trim().toUpperCase();
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN') {
    headers.delete('X-Frame-Options');
  }
}

function copySetCookies(source: Headers, target: Headers): void {
  const maybeGetSetCookie = (source as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    const cookies = maybeGetSetCookie.call(source);
    if (cookies.length > 0) {
      target.delete('Set-Cookie');
      for (const cookie of cookies) {
        target.append('Set-Cookie', cookie);
      }
    }
  }
}

export async function handleAiWorkspaceCanaryRequest(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  const origin = resolveAiWorkspaceOrigin(env);
  if (!origin) {
    return new Response(
      JSON.stringify({ error: 'AI Workspace origin is not configured correctly', request_id: requestId }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Request-Id': requestId,
        },
      },
    );
  }

  const resolution = await resolveAiWorkspaceCohort(request, env);
  const sourceUrl = new URL(request.url);
  const destinationUrl = new URL(`${sourceUrl.pathname}${sourceUrl.search}`, origin);

  const isWebSocketUpgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  const outboundHeaders = new Headers(request.headers);
  for (const name of HOP_BY_HOP_HEADERS) {
    if (isWebSocketUpgrade && name === 'connection') continue;
    outboundHeaders.delete(name);
  }
  for (const name of UNTRUSTED_COHORT_HEADERS) {
    outboundHeaders.delete(name);
  }

  outboundHeaders.set(COHORT_HEADER_NAME, resolution.cohort);
  outboundHeaders.set('X-Request-Id', requestId);
  outboundHeaders.set('X-Forwarded-Host', sourceUrl.host);
  outboundHeaders.set('X-Forwarded-Proto', sourceUrl.protocol.replace(':', ''));

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: outboundHeaders,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: request.redirect,
  };
  if (init.body) init.duplex = 'half';

  const upstreamResponse = await fetch(new Request(destinationUrl, init));
  const responseHeaders = new Headers(upstreamResponse.headers);
  copySetCookies(upstreamResponse.headers, responseHeaders);

  ensureFrameAncestorsCsp(responseHeaders);
  responseHeaders.set(COHORT_HEADER_NAME, resolution.cohort);
  responseHeaders.set('X-Request-Id', requestId);

  // Set sticky cookie on non-override requests when missing or mismatched.
  if (resolution.source !== 'override' && resolution.cookieCohort !== resolution.cohort) {
    responseHeaders.append('Set-Cookie', buildStickyCookieHeader(resolution.cohort));
  }

  return new Response(request.method === 'HEAD' ? null : upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}
