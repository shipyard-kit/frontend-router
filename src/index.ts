import { handleAiWorkspaceCanaryRequest, isAiWorkspaceHost } from './ai-workspace-canary';
import { handleOfrepEdgeProxy, isOfrepEvaluatePath } from './ofrep-edge-proxy';
import { isImmutableStaticAsset, isStaticAsset, routeForPath, staticSectionForPath, type StaticSection } from './routes';
import type { Env, FrontendRoute, WorkerServiceBinding } from './types';

const HOP_BY_HOP_HEADERS = ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding'];
const DEFAULT_VPS_CONSOLE_ORIGIN = 'https://console.svc.plus';
const DEFAULT_VPS_ACCOUNTS_ORIGIN = 'https://accounts.svc.plus';
const RETIRED_API_HOSTS = new Set(['accounts-serverless-prod.svc.plus']);
const AGENT_DISCOVERY_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
  '</auth.md>; rel="authenticate"; type="text/markdown"',
  '</.well-known/agent.json>; rel="service-meta"',
  '</.well-known/mcp/server-card.json>; rel="mcp-server"',
].join(', ');
const HTML_DISCOVERY_ROUTES = new Set<FrontendRoute>(['static', 'ssr-public', 'ssr-content', 'ssr-workspace']);

// Browser auth and console paths must stay pinned to the VPS Console origin.
const BROWSER_CONSOLE_PREFIXES = [
  '/login',
  '/register',
  '/email-verification',
  '/account-recovery',
  '/email',
  '/account-deletion',
  '/logout',
  '/panel',
  '/dashboard',
  '/referrals',
] as const;
const AUTH_CONSOLE_ASSET_PREFIXES = ['/_edge/auth', '/_edge/console'] as const;
// Brand domains render every public page themselves. Account flows and APIs
// stay on the VPS platform origins, while public workspace services remain on
// the brand domain so their links do not fall through to a retired platform URL.
const PLATFORM_ONLY_PREFIXES = [
  ...BROWSER_CONSOLE_PREFIXES,
  '/api',
  ...AUTH_CONSOLE_ASSET_PREFIXES,
] as const;
const PUBLIC_SERVICE_API_PREFIXES = ['/api/ai-workspace', '/api/xworkmate'] as const;
const PUBLIC_WEBSITE_SITEMAP_PATHS = [
  '/',
  '/about',
  '/company',
  '/contact',
  '/privacy',
  '/terms',
  '/support',
  '/products',
  '/products/xworkmate',
  '/products/xconnect',
  '/products/ai-workspace',
  '/products/open-platform',
  '/products/cloud-hub',
  '/prices',
  '/referral',
  '/download',
  '/docs',
  '/blogs',
];

// Confirmed legacy public page families. Unknown routes stay on their existing
// boundary so new application endpoints cannot accidentally be redirected.
const LEGACY_MARKETING_PREFIXES = [
  '/about', '/company', '/contact', '/privacy', '/terms', '/support',
  '/products', '/prices', '/pricing', '/referral', '/download', '/docs', '/blogs', '/blog',
  '/ebooks', '/xworkmate-suite', '/xcloudflow', '/xscopehub',
  '/xconnect', '/global-mesh',
] as const;

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isLegacyMarketingPage(pathname: string): boolean {
  if (pathname === '/') return true;
  // This boundary is shared with Portal and the VPS Nginx route policy.
  if (isStaticAsset(pathname) || (/\.[^/]+$/.test(pathname) && !/\.(?:zh|en)$/.test(pathname)) ||
      pathname.split('/').some((part) => /^(?:api|auth|login|register|oauth|callback|webhook|return|\.well-known|_edge|_next|assets|static)$/i.test(part))) return false;
  return LEGACY_MARKETING_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function isBrowserConsolePath(pathname: string): boolean {
  return BROWSER_CONSOLE_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function isAuthConsoleAssetPath(pathname: string): boolean {
  return AUTH_CONSOLE_ASSET_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function isApiPath(pathname: string): boolean {
  return matchesPrefix(pathname, '/api');
}

function isPlatformOnlyPath(pathname: string): boolean {
  if (isPublicServiceApiPath(pathname)) return false;
  return PLATFORM_ONLY_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function isPublicServiceApiPath(pathname: string): boolean {
  return PUBLIC_SERVICE_API_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
}

function prefersMarkdown(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const accept = request.headers.get('Accept');
  if (!accept) return false;
  return accept.split(',').some((part) => {
    const [mediaType, ...params] = part.trim().toLowerCase().split(';');
    if (mediaType.trim() !== 'text/markdown') return false;
    const qParam = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    if (!qParam) return true;
    const q = Number.parseFloat(qParam.slice(2));
    return Number.isFinite(q) && q > 0;
  });
}

function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const existingTokens = existing
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!existingTokens.includes(token.toLowerCase())) {
    headers.set('Vary', `${existing}, ${token}`);
  }
}

function applyAgentReadinessHeaders(headers: Headers, status: number, route: FrontendRoute): void {
  if (status < 200 || status >= 300 || !HTML_DISCOVERY_ROUTES.has(route)) return;
  const contentType = headers.get('Content-Type')?.toLowerCase() || '';
  if (contentType.includes('text/html')) {
    appendVaryHeader(headers, 'Accept');
    const existingLink = headers.get('Link');
    if (!existingLink) {
      headers.set('Link', AGENT_DISCOVERY_LINK_HEADER);
    } else if (!existingLink.toLowerCase().includes('rel="api-catalog"')) {
      headers.append('Link', AGENT_DISCOVERY_LINK_HEADER);
    }
  } else if (contentType.includes('text/markdown')) {
    appendVaryHeader(headers, 'Accept');
  }
}

function jsonError(message: string, status: number, requestId: string): Response {
  return new Response(JSON.stringify({ error: message, request_id: requestId }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Request-Id': requestId,
    },
  });
}

function requestIdFor(request: Request): string {
  return request.headers.get('X-Request-Id')?.trim() || crypto.randomUUID();
}

function requestWithRouterHeaders(request: Request, requestId: string, route: FrontendRoute): Request {
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  headers.set('X-Request-Id', requestId);
  headers.set('X-Frontend-Route', route);
  headers.set('X-Forwarded-Host', new URL(request.url).host);
  headers.set('X-Forwarded-Proto', new URL(request.url).protocol.replace(':', ''));
  return new Request(request, { headers });
}

function requestForOrigin(request: Request, origin: string, requestId: string, route: FrontendRoute): Request {
  let destinationOrigin: URL;
  try {
    destinationOrigin = new URL(origin);
  } catch {
    throw new Error(`Invalid ${route} origin`);
  }

  if (destinationOrigin.protocol !== 'https:') {
    throw new Error(`${route} origin must use HTTPS`);
  }

  const source = new URL(request.url);
  const destination = new URL(`${source.pathname}${source.search}`, destinationOrigin);
  const withHeaders = requestWithRouterHeaders(request, requestId, route);
  const init: RequestInit & { duplex?: 'half' } = {
    method: withHeaders.method,
    headers: withHeaders.headers,
    body: withHeaders.method === 'GET' || withHeaders.method === 'HEAD' ? undefined : withHeaders.body,
    redirect: withHeaders.redirect,
  };

  // Node's undici requires this for a streaming request body. Cloudflare's
  // Workers runtime accepts the Web Fetch request unchanged.
  if (init.body) init.duplex = 'half';
  return new Request(destination, init);
}

interface ResponseDecorationOptions {
  fallback?: 'vps';
  forceMarkdownContentType?: boolean;
  stripBody?: boolean;
}

function responseWithRouteHeaders(
  response: Response,
  route: FrontendRoute,
  requestId: string,
  options: ResponseDecorationOptions = {},
): Response {
  const headers = new Headers(response.headers);
  if (options.forceMarkdownContentType && response.ok) {
    headers.set('Content-Type', 'text/markdown; charset=utf-8');
  }
  applyAgentReadinessHeaders(headers, response.status, route);
  headers.set('X-Frontend-Route', route);
  headers.set('X-Request-Id', requestId);
  if (options.fallback) {
    headers.set('X-Frontend-Fallback', options.fallback);
  }
  return new Response(options.stripBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function resolveConsoleOrigin(env: Env, websiteHosts: string[]): URL | undefined {
  const configured = env.CONSOLE_ORIGIN !== undefined ? env.CONSOLE_ORIGIN.trim() : DEFAULT_VPS_CONSOLE_ORIGIN;
  if (!configured) return undefined;
  try {
    const parsed = new URL(configured);
    const targetHost = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      targetHost === 'www.svc.plus' ||
      websiteHosts.includes(targetHost)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function consoleRedirectResponse(url: URL, consoleOrigin: URL, requestId: string): Response {
  const target = new URL(consoleOrigin.toString());
  // Assign path/search separately: //evil.example must remain a path.
  target.pathname = url.pathname;
  target.search = url.search;
  return new Response(null, {
    status: 307,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'X-Request-Id': requestId,
    },
  });
}

function resolveApiOrigin(env: Env, defaultToVps = false): string | undefined {
  const configured = env.API_ORIGIN?.trim();
  if (!configured) {
    return defaultToVps ? DEFAULT_VPS_ACCOUNTS_ORIGIN : undefined;
  }
  try {
    const parsed = new URL(configured);
    if (RETIRED_API_HOSTS.has(parsed.hostname.toLowerCase())) {
      return DEFAULT_VPS_ACCOUNTS_ORIGIN;
    }
  } catch {
    // Let requestForOrigin validate malformed origins consistently.
  }
  return configured;
}

function resolveVpsFallbackOrigin(env: Env, requestHostname: string): string | undefined {
  const configured = env.VPS_FALLBACK_ORIGIN?.trim();
  if (!configured) return undefined;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    if (parsed.hostname.toLowerCase() === requestHostname.toLowerCase()) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function shouldFallbackStatus(status: number): boolean {
  return status === 404 || status === 429 || (status >= 500 && status <= 599);
}

function canFallbackToVps(request: Request, route: FrontendRoute): boolean {
  return (request.method === 'GET' || request.method === 'HEAD') && route !== 'api' && route !== 'api-auth';
}

function publicWebsiteDocumentResponse(request: Request, url: URL): Response | undefined {
  let body: string;
  let contentType: string;

  if (url.pathname === '/robots.txt') {
    body = `User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`;
    contentType = 'text/plain; charset=utf-8';
  } else if (url.pathname === '/sitemap.xml') {
    const entries = PUBLIC_WEBSITE_SITEMAP_PATHS
      .map((path) => `  <url><loc>${url.origin}${path}</loc></url>`)
      .join('\n');
    body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
    contentType = 'application/xml; charset=utf-8';
  } else {
    return undefined;
  }

  return new Response(request.method === 'HEAD' ? null : body, {
    headers: {
      'Cache-Control': 'public, max-age=300, s-maxage=3600',
      'Content-Type': contentType,
      'X-Robots-Tag': 'all',
    },
  });
}

function bindingForRoute(env: Env, route: FrontendRoute): WorkerServiceBinding | undefined {
  switch (route) {
    case 'ssr-auth':
      return env.SSR_AUTH;
    case 'ssr-content':
      return env.SSR_CONTENT;
    case 'ssr-console':
      return env.SSR_CONSOLE;
    case 'ssr-workspace':
      return env.SSR_WORKSPACE;
    case 'ssr-public':
      return env.SSR_PUBLIC;
    default:
      return undefined;
  }
}

/**
 * Origin for a content section that is published as a prebuilt static site.
 *
 * Returns undefined when the section has no origin configured, which leaves the
 * path on its SSR boundary. Each section reads its own variable, so one can be
 * moved to its own Pages project — and republished on its own cadence — without
 * touching the others or the main site.
 */
function staticOriginFor(env: Env, pathname: string): string | undefined {
  const section = staticSectionForPath(pathname);
  if (!section) return undefined;
  const key = `PAGES_ORIGIN_${section.toUpperCase() as Uppercase<StaticSection>}` as const;
  return env[key]?.trim() || undefined;
}

function parseTtlSeconds(value: string | undefined, defaultSeconds: number): number {
  if (!value) return defaultSeconds;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultSeconds;
}

async function dispatch(
  request: Request,
  env: Env,
  route: FrontendRoute,
  requestId: string,
  staticOrigin?: string,
  defaultApiToVps = false,
): Promise<Response> {
  if (route === 'static') {
    const origin = staticOrigin || env.PAGES_ORIGIN;
    if (!origin) return jsonError('Pages origin is not configured', 500, requestId);
    const originRequest = requestForOrigin(request, origin, requestId, route);
    const pathname = new URL(request.url).pathname;

    // Only fingerprinted/static asset prefixes get cacheEverything + immutable.
    // HTML pages in static_sections must remain negotiable and non-immutable.
    if (!isImmutableStaticAsset(pathname)) {
      return fetch(originRequest);
    }

    const ttl = parseTtlSeconds(env.STATIC_CACHE_TTL, 604800);
    const response = await fetch(originRequest, {
      cf: {
        cacheEverything: true,
        cacheTtl: ttl,
      },
    } as RequestInit);

    if (response.ok) {
      const currentCacheControl = response.headers.get('Cache-Control');
      if (!currentCacheControl || currentCacheControl.includes('max-age=0') || currentCacheControl.includes('no-cache')) {
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', `public, max-age=${ttl}, s-maxage=${ttl}, immutable`);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
    return response;
  }

  if (route === 'api') {
    const apiOrigin = resolveApiOrigin(env, defaultApiToVps);
    if (!apiOrigin) return jsonError('API origin is not configured', 500, requestId);
    return fetch(requestForOrigin(request, apiOrigin, requestId, route));
  }

  if (route === 'api-auth') {
    if (!env.API_AUTH) return jsonError('API auth binding is not configured', 500, requestId);
    return env.API_AUTH.fetch(requestWithRouterHeaders(request, requestId, route));
  }

  const binding = bindingForRoute(env, route);
  if (!binding) return jsonError(`Service binding for ${route} is not configured`, 500, requestId);
  return binding.fetch(requestWithRouterHeaders(request, requestId, route));
}

async function dispatchWithVpsFallback(
  request: Request,
  env: Env,
  route: FrontendRoute,
  requestId: string,
  requestHostname: string,
  options: {
    staticOrigin?: string;
    defaultApiToVps?: boolean;
    forceMarkdownContentType?: boolean;
    stripBody?: boolean;
  } = {},
): Promise<Response> {
  const vpsFallbackOrigin = canFallbackToVps(request, route)
    ? resolveVpsFallbackOrigin(env, requestHostname)
    : undefined;
  const decoration: ResponseDecorationOptions = {
    forceMarkdownContentType: options.forceMarkdownContentType,
    stripBody: options.stripBody,
  };

  let primaryResponse: Response | undefined;
  try {
    primaryResponse = await dispatch(
      request,
      env,
      route,
      requestId,
      options.staticOrigin,
      options.defaultApiToVps,
    );
  } catch (error) {
    if (!vpsFallbackOrigin) {
      console.error(`frontend-router request failed (${route})`, error);
      return jsonError('upstream_unreachable', 502, requestId);
    }
    console.error(`frontend-router primary failed (${route}), falling back to VPS`, error);
    try {
      const fallbackResponse = await fetch(requestForOrigin(request, vpsFallbackOrigin, requestId, route));
      return responseWithRouteHeaders(fallbackResponse, route, requestId, { ...decoration, fallback: 'vps' });
    } catch (fallbackError) {
      console.error(`frontend-router VPS fallback failed (${route})`, fallbackError);
      return jsonError('upstream_unreachable', 502, requestId);
    }
  }

  if (vpsFallbackOrigin && shouldFallbackStatus(primaryResponse.status)) {
    try {
      const fallbackResponse = await fetch(requestForOrigin(request, vpsFallbackOrigin, requestId, route));
      await primaryResponse.body?.cancel().catch(() => undefined);
      return responseWithRouteHeaders(fallbackResponse, route, requestId, { ...decoration, fallback: 'vps' });
    } catch (fallbackError) {
      console.error(`frontend-router VPS fallback failed after ${primaryResponse.status} (${route})`, fallbackError);
    }
  }

  return responseWithRouteHeaders(primaryResponse, route, requestId, decoration);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdFor(request);
    const url = new URL(request.url);
    const { pathname } = url;
    const hostname = url.hostname.toLowerCase();
    if (isOfrepEvaluatePath(pathname)) {
      return handleOfrepEdgeProxy(request, env, requestId);
    }
    if (isAiWorkspaceHost(hostname, env)) {
      return handleAiWorkspaceCanaryRequest(request, env, requestId);
    }
    const isWwwHost = hostname === 'www.svc.plus';

    // The public OpenNext boundary does not run Portal middleware.
    if (isWwwHost && isLegacyMarketingPage(pathname) &&
        (request.method === 'GET' || request.method === 'HEAD')) {
      const target = new URL('https://xworktech.com/');
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) {
        const value = url.searchParams.get(key);
        if (value && value.length <= 128) target.searchParams.set(key, value);
      }
      return new Response(null, { status: 307, headers: {
        Location: target.toString(), 'Cache-Control': 'private, no-store', 'X-Request-Id': requestId,
      } });
    }

    const websiteHosts = (env.WEBSITE_HOSTS || '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
    const isBrandHost = websiteHosts.includes(hostname);

    // Public discovery files belong to the Portal build, not the fixed edge
    // sitemap or a separately configured legacy static products origin.
    const isDiscoveryDocument = pathname === '/robots.txt'
      || pathname === '/llms.txt' || pathname === '/llms-full.txt'
      || pathname === '/auth.md'
      || /^\/products\/[a-z0-9-]+(?:\.en)?\.md$/.test(pathname)
      || (isBrandHost && pathname === '/sitemap.xml');
    if (isDiscoveryDocument && (request.method === 'GET' || request.method === 'HEAD')) {
      return dispatchWithVpsFallback(request, env, 'ssr-public', requestId, hostname, {
        forceMarkdownContentType: pathname.endsWith('.md'),
        stripBody: request.method === 'HEAD',
      });
    }

    // Crawler metadata belongs to every public frontend host, including the
    // console aliases. Keep it same-origin so an auditor never follows a
    // stale Pages or platform sitemap.
    if ((pathname === '/robots.txt' || pathname === '/sitemap.xml') && (request.method === 'GET' || request.method === 'HEAD')) {
      const publicWebsiteDocument = publicWebsiteDocumentResponse(request, url);
      if (publicWebsiteDocument) {
        return responseWithRouteHeaders(publicWebsiteDocument, 'static', requestId);
      }
    }

    if (isBrandHost) {
      // The brand domains own every public page and its build assets. Never
      // dispatch account pages, API calls, or Server Actions on these hosts.
      if (request.method !== 'GET' && request.method !== 'HEAD' && !isPublicServiceApiPath(pathname)) {
        return jsonError('Use the platform origin for non-read requests', 421, requestId);
      }
      if (isBrowserConsolePath(pathname)) {
        const consoleOrigin = resolveConsoleOrigin(env, websiteHosts);
        if (!consoleOrigin) {
          return jsonError('Console origin is not configured correctly', 500, requestId);
        }
        return consoleRedirectResponse(url, consoleOrigin, requestId);
      }
      if (isPlatformOnlyPath(pathname)) {
        return jsonError('Use the platform origin for API and console requests', 421, requestId);
      }
    }

    // Hard invariant: www.svc.plus must never serve auth/console UI or APIs
    // from Cloudflare Workers. Redirect browser auth/console routes to VPS
    // console.svc.plus and proxy /api/* to VPS accounts.svc.plus.
    if (isWwwHost) {
      if (isBrowserConsolePath(pathname)) {
        const consoleOrigin = resolveConsoleOrigin(env, websiteHosts);
        if (!consoleOrigin) {
          return jsonError('Console origin is not configured correctly', 500, requestId);
        }
        return consoleRedirectResponse(url, consoleOrigin, requestId);
      }
      if (isAuthConsoleAssetPath(pathname)) {
        return jsonError('Use the console origin for auth and console assets', 421, requestId);
      }
      if (isApiPath(pathname)) {
        return dispatchWithVpsFallback(request, env, 'api', requestId, hostname, {
          defaultApiToVps: true,
        });
      }
    }

    if (pathname === '/dashboard' || pathname === '/dashboard/') {
      url.pathname = '/panel';
      return Response.redirect(url.toString(), 301);
    }

    if (isBrandHost && (pathname === '/mcp' || pathname === '/mcp/') &&
        (request.method === 'GET' || request.method === 'HEAD')) {
      const target = new URL('/.well-known/mcp/server-card.json', url.origin);
      return new Response(null, {
        status: 308,
        headers: {
          Location: target.toString(),
          'Cache-Control': 'public, max-age=300, s-maxage=3600',
          'X-Request-Id': requestId,
        },
      });
    }

    // Check Accept: text/markdown BEFORE staticOriginFor so markdown
    // negotiation bypasses static CF Pages and reaches origin / VPS fallback.
    const wantsMarkdown = prefersMarkdown(request);
    const staticOrigin = wantsMarkdown ? undefined : staticOriginFor(env, pathname);
    const route = staticOrigin ? 'static' : routeForPath(pathname);

    return dispatchWithVpsFallback(request, env, route, requestId, hostname, { staticOrigin });
  },
};
