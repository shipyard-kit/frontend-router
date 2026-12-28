import type { Env } from './types';

export const OFREP_EVALUATE_PREFIX = '/ofrep/v1/evaluate/flags';
export const DEFAULT_OFREP_ORIGIN_URL = 'https://accounts.svc.plus';
export const OFREP_MAX_EDGE_BODY_BYTES = 8192;
export const OFREP_EDGE_HEADER = 'X-OFREP-Edge';

const HOP_BY_HOP_HEADERS = ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding'];
const UNTRUSTED_HEADER_PREFIXES = ['x-trusted-', 'x-internal-', 'x-forwarded-user'];
const ALLOWED_FORWARD_REQUEST_HEADERS = [
  'cookie',
  'authorization',
  'if-none-match',
  'content-type',
  'accept',
];
const ALLOWED_PASSTHROUGH_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'cache-control',
  'retry-after',
  'vary',
];

export function isOfrepEvaluatePath(pathname: string): boolean {
  if (pathname === OFREP_EVALUATE_PREFIX) return true;
  if (!pathname.startsWith(`${OFREP_EVALUATE_PREFIX}/`)) return false;
  const key = pathname.slice(OFREP_EVALUATE_PREFIX.length + 1);
  return key.length > 0 && !key.includes('/');
}

function isSvcPlusOrigin(origin: string | null): string | undefined {
  if (!origin) return undefined;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:') return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host === 'svc.plus' || host.endsWith('.svc.plus')) {
      return parsed.origin;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveOfrepOriginUrl(env: Env): URL | undefined {
  const configured = env.OFREP_ORIGIN_URL?.trim() || DEFAULT_OFREP_ORIGIN_URL;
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

function ofrepJsonError(
  errorCode: string,
  errorDetails: string,
  status: number,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ errorCode, errorDetails }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Request-Id': requestId,
      [OFREP_EDGE_HEADER]: 'pass-through',
      ...extraHeaders,
    },
  });
}

function applyCorsHeaders(headers: Headers, request: Request): void {
  const allowedOrigin = isSvcPlusOrigin(request.headers.get('Origin'));
  if (!allowedOrigin) return;
  headers.set('Access-Control-Allow-Origin', allowedOrigin);
  headers.set('Access-Control-Allow-Credentials', 'true');
  const existingVary = headers.get('Vary');
  if (!existingVary) {
    headers.set('Vary', 'Origin');
  } else if (!existingVary.toLowerCase().split(',').map((v) => v.trim()).includes('origin')) {
    headers.set('Vary', `${existingVary}, Origin`);
  }
}

function copySetCookies(source: Headers, target: Headers): void {
  const maybeGetSetCookie = (source as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    const cookies = maybeGetSetCookie.call(source);
    for (const cookie of cookies) {
      target.append('Set-Cookie', cookie);
    }
    return;
  }
  const single = source.get('Set-Cookie');
  if (single) {
    target.append('Set-Cookie', single);
  }
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | 'too_large'> {
  const declaredLength = request.headers.get('Content-Length');
  if (declaredLength) {
    const parsedLength = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return 'too_large';
    }
  }
  if (!request.body) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Stateless, bypassable thin edge pass-through for OFREP v1 evaluation endpoints.
 * Performs outer HTTP method/size guarding, strips untrusted internal spoofing
 * headers, and faithfully passes negotiation/cache/cookie headers to the
 * authoritative Core Origin (never owns identity truth or vendor credentials).
 */
export async function handleOfrepEdgeProxy(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    const headers = new Headers({
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-None-Match, Accept',
      'Access-Control-Expose-Headers': 'ETag, Retry-After, X-OFREP-Edge, X-Request-Id',
      'Access-Control-Max-Age': '600',
      'X-Request-Id': requestId,
      [OFREP_EDGE_HEADER]: 'pass-through',
    });
    applyCorsHeaders(headers, request);
    return new Response(null, { status: 204, headers });
  }

  if (request.method !== 'POST') {
    return ofrepJsonError(
      'GENERAL',
      'Method not allowed; use POST',
      405,
      requestId,
      { Allow: 'POST, OPTIONS' },
    );
  }

  const origin = resolveOfrepOriginUrl(env);
  if (!origin) {
    return ofrepJsonError('GENERAL', 'OFREP origin URL is not configured correctly', 500, requestId);
  }

  const bodyBytes = await readBoundedBody(request, OFREP_MAX_EDGE_BODY_BYTES);
  if (bodyBytes === 'too_large') {
    return ofrepJsonError('INVALID_CONTEXT', 'Payload exceeds edge limit', 400, requestId);
  }

  const sourceUrl = new URL(request.url);
  const destinationUrl = new URL(`${sourceUrl.pathname}${sourceUrl.search}`, origin);

  const outboundHeaders = new Headers();
  for (const name of ALLOWED_FORWARD_REQUEST_HEADERS) {
    if (
      HOP_BY_HOP_HEADERS.includes(name) ||
      UNTRUSTED_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      continue;
    }
    const value = request.headers.get(name);
    if (value !== null) {
      outboundHeaders.set(name, value);
    }
  }
  outboundHeaders.set('X-Request-Id', requestId);
  outboundHeaders.set('X-Forwarded-Host', sourceUrl.host);
  outboundHeaders.set('X-Forwarded-Proto', sourceUrl.protocol.replace(':', ''));

  const upstreamResponse = await fetch(
    new Request(destinationUrl, {
      method: 'POST',
      headers: outboundHeaders,
      body: bodyBytes.byteLength > 0 ? (bodyBytes.buffer as ArrayBuffer) : undefined,
      redirect: 'manual',
    }),
  );

  const responseHeaders = new Headers();
  for (const name of ALLOWED_PASSTHROUGH_RESPONSE_HEADERS) {
    const value = upstreamResponse.headers.get(name);
    if (value !== null) {
      responseHeaders.set(name, value);
    }
  }
  copySetCookies(upstreamResponse.headers, responseHeaders);
  responseHeaders.set('X-Request-Id', requestId);
  responseHeaders.set(OFREP_EDGE_HEADER, 'pass-through');
  applyCorsHeaders(responseHeaders, request);

  if (upstreamResponse.status === 304) {
    await upstreamResponse.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 304, statusText: upstreamResponse.statusText, headers: responseHeaders });
  }

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}
