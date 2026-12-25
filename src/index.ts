import { isStaticAsset, routeForPath, staticSectionForPath, type StaticSection } from './routes';
import type { Env, FrontendRoute, WorkerServiceBinding } from './types';

const HOP_BY_HOP_HEADERS = ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding'];
// Brand domains render every public page themselves. Account flows and APIs
// stay on the platform origin, while public workspace services remain on the
// brand domain so their links do not fall through to a retired platform URL.
const PLATFORM_ONLY_PREFIXES = [
  '/login',
  '/register',
  '/email-verification',
  '/logout',
  '/panel',
  '/dashboard',
  '/referrals',
  '/api',
  '/_edge/auth',
  '/_edge/console',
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

function isLegacyMarketingPage(pathname: string): boolean {
  if (pathname === '/') return true;
  // This boundary is shared with Portal and the VPS Nginx route policy.
  if (isStaticAsset(pathname) || (/\.[^/]+$/.test(pathname) && !/\.(?:zh|en)$/.test(pathname)) ||
      pathname.split('/').some((part) => /^(?:api|auth|login|register|oauth|callback|webhook|return|\.well-known|_edge|_next|assets|static)$/i.test(part))) return false;
  return LEGACY_MARKETING_PREFIXES.some((prefix) =>
    pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function isPlatformOnlyPath(pathname: string): boolean {
  if (isPublicServiceApiPath(pathname)) return false;
  return PLATFORM_ONLY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function isPublicServiceApiPath(pathname: string): boolean {
  return PUBLIC_SERVICE_API_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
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

function responseWithRouteHeaders(response: Response, route: FrontendRoute, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Frontend-Route', route);
  headers.set('X-Request-Id', requestId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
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
): Promise<Response> {
  if (route === 'static') {
    const origin = staticOrigin || env.PAGES_ORIGIN;
    if (!origin) return jsonError('Pages origin is not configured', 500, requestId);
    const ttl = parseTtlSeconds(env.STATIC_CACHE_TTL, 604800);
    const originRequest = requestForOrigin(request, origin, requestId, route);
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
    if (!env.API_ORIGIN) return jsonError('API origin is not configured', 500, requestId);
    return fetch(requestForOrigin(request, env.API_ORIGIN, requestId, route));
  }

  if (route === 'api-auth') {
    if (!env.API_AUTH) return jsonError('API auth binding is not configured', 500, requestId);
    return env.API_AUTH.fetch(requestWithRouterHeaders(request, requestId, route));
  }

  const binding = bindingForRoute(env, route);
  if (!binding) return jsonError(`Service binding for ${route} is not configured`, 500, requestId);
  return binding.fetch(requestWithRouterHeaders(request, requestId, route));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdFor(request);
    const url = new URL(request.url);
    const { pathname } = url;
    // The public OpenNext boundary does not run Portal middleware.
    if (url.hostname === 'www.svc.plus' && isLegacyMarketingPage(pathname) &&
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

    const websiteHosts = (env.WEBSITE_HOSTS || '').split(',').map(host => host.trim().toLowerCase());
    const isBrandHost = websiteHosts.includes(url.hostname.toLowerCase());
    // Public discovery files belong to the Portal build, not the fixed edge
    // sitemap or a separately configured legacy static products origin.
    const isDiscoveryDocument = pathname === '/robots.txt'
      || pathname === '/llms.txt' || pathname === '/llms-full.txt'
      || /^\/products\/[a-z0-9-]+(?:\.en)?\.md$/.test(pathname)
      || (isBrandHost && pathname === '/sitemap.xml');
    if (isDiscoveryDocument && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const upstream = await dispatch(request, env, 'ssr-public', requestId);
        const headers = new Headers(upstream.headers);
        if (upstream.ok && pathname.endsWith('.md')) headers.set('Content-Type', 'text/markdown; charset=utf-8');
        return responseWithRouteHeaders(new Response(request.method === 'HEAD' ? null : upstream.body, {
          status: upstream.status, statusText: upstream.statusText, headers,
        }), 'ssr-public', requestId);
      } catch (error) {
        console.error('Public discovery upstream unavailable', error);
        return jsonError('upstream_unreachable', 502, requestId);
      }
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

    if (websiteHosts.includes(url.hostname.toLowerCase())) {
      // The brand domains own every public page and its build assets. Never
      // dispatch account pages, API calls, or Server Actions on these hosts.
      if (request.method !== 'GET' && request.method !== 'HEAD' && !isPublicServiceApiPath(pathname)) {
        return jsonError('Use the platform origin for non-read requests', 421, requestId);
      }
      const publicWebsiteDocument = publicWebsiteDocumentResponse(request, url);
      if (publicWebsiteDocument) {
        return responseWithRouteHeaders(publicWebsiteDocument, 'static', requestId);
      }
      if (isPlatformOnlyPath(pathname)) {
        let platform: URL;
        try {
          platform = new URL(env.PLATFORM_ORIGIN || '');
          if (platform.protocol !== 'https:' || platform.username || platform.password
              || websiteHosts.includes(platform.hostname)) throw new Error('Invalid platform origin');
        } catch {
          return jsonError('Platform origin is not configured correctly', 500, requestId);
        }
        // Assign path/search separately: //evil.example must remain a path.
        platform.pathname = pathname;
        platform.search = url.search;
        return new Response(null, { status: 302, headers: {
          Location: platform.toString(), 'Cache-Control': 'no-store', 'X-Request-Id': requestId,
        } });
      }
    }

    if (pathname === '/dashboard' || pathname === '/dashboard/') {
      url.pathname = '/panel';
      return Response.redirect(url.toString(), 301);
    }

    const staticOrigin = staticOriginFor(env, pathname);
    const route = staticOrigin ? 'static' : routeForPath(pathname);

    try {
      const response = await dispatch(request, env, route, requestId, staticOrigin);
      return responseWithRouteHeaders(response, route, requestId);
    } catch (error) {
      console.error(`frontend-router request failed (${route})`, error);
      return jsonError('upstream_unreachable', 502, requestId);
    }
  },
};
