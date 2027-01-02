import { describe, expect, it, vi } from 'vitest';

import worker from '../src/index';
import type { Env, WorkerServiceBinding } from '../src/types';

function binding(response: Response): WorkerServiceBinding {
  return { fetch: vi.fn().mockResolvedValue(response) };
}

function env(overrides: Partial<Env> = {}): Env {
  return {
    PAGES_ORIGIN: 'https://portal.pages.dev',
    API_ORIGIN: 'https://accounts.example.test',
    API_AUTH: binding(new Response('api-auth')),
    SSR_AUTH: binding(new Response('auth')),
    SSR_CONTENT: binding(new Response('content')),
    SSR_CONSOLE: binding(new Response('console')),
    SSR_WORKSPACE: binding(new Response('workspace')),
    SSR_PUBLIC: binding(new Response('public')),
    ...overrides,
  };
}

describe('frontend-router worker', () => {
  it('keeps the referral BFF session and private response on Console', async () => {
    const runtime = env({ SSR_CONSOLE: binding(new Response('{}', { headers: { 'Cache-Control': 'no-store' } })) });
    const response = await worker.fetch(new Request('https://svc.plus/api/auth/referrals/settlements', {
      method: 'POST', headers: { Cookie: 'xc_session=local-test-session', 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: 'usd', idempotencyKey: 'local-test-request' }),
    }), runtime);
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-console');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const forwarded = vi.mocked(runtime.SSR_CONSOLE!.fetch).mock.calls[0][0];
    expect(forwarded.headers.get('Cookie')).toBe('xc_session=local-test-session');
    expect(forwarded.method).toBe('POST');
    expect(runtime.API_AUTH?.fetch).not.toHaveBeenCalled();
  });
  it('dispatches a console route to its SSR binding', async () => {
    const runtime = env();
    const response = await worker.fetch(new Request('https://console.example.test/panel/account'), runtime);

    expect(await response.text()).toBe('console');
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-console');
    expect(runtime.SSR_CONSOLE?.fetch).toHaveBeenCalledOnce();
    const forwarded = vi.mocked(runtime.SSR_CONSOLE!.fetch).mock.calls[0][0];
    expect(forwarded.headers.get('X-Forwarded-Host')).toBe('console.example.test');
  });

  it('serves crawler metadata on a console alias', async () => {
    const runtime = env();
    const response = await worker.fetch(new Request('https://console.onwalk.net/sitemap.xml'), runtime);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/xml');
    const sitemap = await response.text();
    expect(sitemap).toContain('<loc>https://console.onwalk.net/privacy</loc>');
    expect(sitemap).toContain('<loc>https://console.onwalk.net/referral</loc>');
    expect(sitemap).not.toContain('<loc>https://console.onwalk.net/referrals</loc>');
    expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
  });

  it('keeps a content section on its SSR boundary until an origin is configured', async () => {
    const runtime = env();
    const response = await worker.fetch(new Request('https://console.example.test/blogs/edge-routing'), runtime);

    expect(await response.text()).toBe('content');
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-content');
  });

  it('serves a configured content section from its own static origin', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('static blogs'));
    try {
      const runtime = env({ PAGES_ORIGIN_BLOGS: 'https://blogs.pages.dev' });
      const response = await worker.fetch(new Request('https://console.example.test/blogs/edge-routing'), runtime);

      expect(await response.text()).toBe('static blogs');
      expect(response.headers.get('X-Frontend-Route')).toBe('static');
      expect(runtime.SSR_CONTENT?.fetch).not.toHaveBeenCalled();
      const forwarded = fetchSpy.mock.calls[0][0] as Request;
      expect(forwarded.url).toBe('https://blogs.pages.dev/blogs/edge-routing');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('leaves the other sections alone when one is published statically', async () => {
    const runtime = env({ PAGES_ORIGIN_BLOGS: 'https://blogs.pages.dev' });
    const response = await worker.fetch(new Request('https://console.example.test/docs/01-console/overview'), runtime);

    expect(await response.text()).toBe('content');
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-content');
  });

  it('sends boundary-prefixed build assets back to the owning SSR binding', async () => {
    const runtime = env();
    const response = await worker.fetch(
      new Request('https://console.example.test/_edge/public/_next/static/chunks/app.css'),
      runtime,
    );

    expect(await response.text()).toBe('public');
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-public');
    expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
  });

  it('dispatches browser login through the Portal auth BFF', async () => {
    const runtime = env();
    const response = await worker.fetch(
      new Request('https://console.example.test/api/auth/login', { method: 'POST', body: '{}' }),
      runtime,
    );

    expect(await response.text()).toBe('auth');
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-auth');
    expect(runtime.SSR_AUTH?.fetch).toHaveBeenCalledOnce();
    const forwarded = vi.mocked(runtime.SSR_AUTH!.fetch).mock.calls[0][0];
    expect(forwarded.headers.get('X-Frontend-Route')).toBe('ssr-auth');
  });

  it.each([
    ['GET', '/api/operations/catalog'],
    ['POST', '/api/operations/plans'],
    ['POST', '/api/operations/mcp'],
  ] as const)('forwards Operations %s %s with its original auth and origin', async (method, path) => {
    const runtime = env();
    const response = await worker.fetch(new Request(`https://console.example.test${path}`, {
      method,
      headers: { Cookie: 'xc_session=opaque-session', Origin: 'https://console.example.test' },
      body: method === 'POST' ? '{}' : undefined,
    }), runtime);
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-console');
    expect(runtime.SSR_CONSOLE?.fetch).toHaveBeenCalledOnce();
    const forwarded = vi.mocked(runtime.SSR_CONSOLE!.fetch).mock.calls[0][0];
    expect(forwarded.url).toBe(`https://console.example.test${path}`);
    expect(forwarded.headers.get('Cookie')).toBe('xc_session=opaque-session');
    expect(forwarded.headers.get('Origin')).toBe('https://console.example.test');
  });

  it.each([
    ['GET', '/api/xconnect-zero/overview'],
    ['GET', '/api/xconnect-zero/networks'],
    ['GET', '/api/xconnect-zero/devices'],
    ['GET', '/api/xconnect-zero/invites'],
    ['POST', '/api/xconnect-zero/networks/bootstrap'],
    ['POST', '/api/xconnect-zero/invites'],
    ['POST', '/api/xconnect-zero/devices/device-123/revoke'],
    ['PUT', '/api/xconnect-zero/networks/network-123/policy'],
  ] as const)('dispatches XConnect Zero BFF %s %s through the Console SSR binding', async (method, path) => {
    const runtime = env();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('generic API origin must not be called'));
    try {
      const response = await worker.fetch(
        new Request(`https://console.example.test${path}`, {
          method,
          headers: { Cookie: 'xc_session=opaque-session' },
          body: method === 'GET' ? undefined : '{}',
        }),
        runtime,
      );

      expect(await response.text()).toBe('console');
      expect(response.headers.get('X-Frontend-Route')).toBe('ssr-console');
      expect(runtime.SSR_CONSOLE?.fetch).toHaveBeenCalledOnce();
      expect(fetchSpy).not.toHaveBeenCalled();
      const forwarded = vi.mocked(runtime.SSR_CONSOLE!.fetch).mock.calls[0][0];
      expect(forwarded.url).toBe(`https://console.example.test${path}`);
      expect(forwarded.headers.get('Cookie')).toBe('xc_session=opaque-session');
      expect(forwarded.headers.get('X-Forwarded-Host')).toBe('console.example.test');
      expect(forwarded.headers.get('X-Frontend-Route')).toBe('ssr-console');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps a similarly named non-BFF API path on the generic Accounts origin', async () => {
    const runtime = env();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('gateway'));
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/api/xconnect-zeroevil/overview'),
        runtime,
      );

      expect(await response.text()).toBe('gateway');
      expect(response.headers.get('X-Frontend-Route')).toBe('api');
      expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
      const forwarded = fetchSpy.mock.calls[0][0] as Request;
      expect(forwarded.url).toBe('https://accounts.example.test/api/xconnect-zeroevil/overview');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns a configuration error when the Portal auth BFF binding is missing', async () => {
    const response = await worker.fetch(
      new Request('https://console.example.test/api/auth/login'),
      env({ SSR_AUTH: undefined }),
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: 'Service binding for ssr-auth is not configured' });
  });

  it('keeps versioned Accounts auth APIs on the auth gateway binding', async () => {
    const runtime = env();
    const response = await worker.fetch(
      new Request('https://console.example.test/api/v1/auth/session'),
      runtime,
    );

    expect(await response.text()).toBe('api-auth');
    expect(response.headers.get('X-Frontend-Route')).toBe('api-auth');
    expect(runtime.API_AUTH?.fetch).toHaveBeenCalledOnce();
  });

  it('proxies non-auth API requests through the configured Accounts gateway origin', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('gateway'));
    const response = await worker.fetch(
      new Request('https://console.example.test/api/users', { method: 'GET' }),
      env(),
    );

    expect(await response.text()).toBe('gateway');
    expect(response.headers.get('X-Frontend-Route')).toBe('api');
    const forwarded = fetchMock.mock.calls[0][0] as Request;
    expect(forwarded.url).toBe('https://accounts.example.test/api/users');
    expect(forwarded.headers.get('X-Frontend-Route')).toBe('api');
    fetchMock.mockRestore();
  });

  it('returns a configuration error instead of falling through to SSR for API paths', async () => {
    const runtime = env({ API_ORIGIN: undefined });
    const response = await worker.fetch(new Request('https://console.example.test/api/users'), runtime);

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: 'API origin is not configured' });
    expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
  });

  it('redirects /dashboard and /dashboard/ to /panel with 301', async () => {
    const response = await worker.fetch(new Request('https://console.example.test/dashboard?foo=bar'), env());

    expect(response.status).toBe(301);
    expect(response.headers.get('Location')).toBe('https://console.example.test/panel?foo=bar');
  });

  it('enriches immutable static asset responses with immutable Cache-Control when upstream returns weak cache', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('image data', {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=0, must-revalidate' },
      }),
    );
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/assets/logo.svg'),
        env(),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=604800, s-maxage=604800, immutable');
      expect(response.headers.get('X-Frontend-Route')).toBe('static');
      expect(fetchSpy.mock.calls[0][1]).toMatchObject({
        cf: { cacheEverything: true, cacheTtl: 604800 },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('respects custom STATIC_CACHE_TTL configured via GitOps / environment variables', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('css data', {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=0' },
      }),
    );
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/_next/static/css/app.css'),
        env({ STATIC_CACHE_TTL: '86400' }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=86400, s-maxage=86400, immutable');
      expect(response.headers.get('X-Frontend-Route')).toBe('static');
      expect(fetchSpy.mock.calls[0][1]).toMatchObject({
        cf: { cacheEverything: true, cacheTtl: 86400 },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not apply cacheEverything or immutable caching to HTML static_sections and preserves Vary/Link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><body>Blog</body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=0, must-revalidate',
          Vary: 'Accept-Encoding',
        },
      }),
    );
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/blogs/edge-routing'),
        env({ PAGES_ORIGIN_BLOGS: 'https://blogs.pages.dev' }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('X-Frontend-Route')).toBe('static');
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
      expect(response.headers.get('Cache-Control')).not.toContain('immutable');
      expect(response.headers.get('Vary')).toBe('Accept-Encoding, Accept');
      expect(response.headers.get('Link')).toContain('</.well-known/api-catalog>; rel="api-catalog"');
      expect(response.headers.get('Link')).toContain('</auth.md>; rel="authenticate"; type="text/markdown"');
      expect(fetchSpy.mock.calls[0][1]).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('preserves upstream RFC 8288 Link and Vary: Accept without duplicating headers on HTML responses', async () => {
    const upstreamLink = '</.well-known/api-catalog>; rel="api-catalog", </llms.txt>; rel="describedby"';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><body>Product</body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          Vary: 'Accept',
          Link: upstreamLink,
        },
      }),
    );
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/products/xconnect'),
        env({ PAGES_ORIGIN_PRODUCTS: 'https://products.pages.dev' }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Vary')).toBe('Accept');
      expect(response.headers.get('Link')).toBe(upstreamLink);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not force immutable caching on non-prefix static assets such as /marketing/*', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('svg data', {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=0, must-revalidate' },
      }),
    );
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/marketing/logo.svg'),
        env(),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
      expect(fetchSpy.mock.calls[0][1]).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('repoints retired accounts-serverless-prod.svc.plus API_ORIGIN to VPS accounts.svc.plus', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('vps-accounts'));
    try {
      const response = await worker.fetch(
        new Request('https://console.example.test/api/users?limit=10'),
        env({ API_ORIGIN: 'https://accounts-serverless-prod.svc.plus' }),
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('vps-accounts');
      expect(response.headers.get('X-Frontend-Route')).toBe('api');
      const forwarded = fetchSpy.mock.calls[0][0] as Request;
      expect(forwarded.url).toBe('https://accounts.svc.plus/api/users?limit=10');
      expect(forwarded.headers.get('X-Forwarded-Host')).toBe('console.example.test');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('brand domains', () => {
  const website = { WEBSITE_HOSTS: 'xworktech.com,www.xworktech.com', PLATFORM_ORIGIN: 'https://svc.plus' };

  for (const host of ['xworktech.com', 'www.xworktech.com']) {
    it(`serves the homepage on ${host}`, async () => {
      const runtime = env(website);
      const response = await worker.fetch(new Request(`https://${host}/?lang=zh`), runtime);
      expect(response.status).toBe(200);
      expect(response.headers.get('Location')).toBeNull();
      expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
    });
    for (const path of ['/about', '/privacy', '/terms', '/contact', '/support', '/privacy/', '/referral']) {
      it(`serves ${host}${path} on the brand domain`, async () => {
        const runtime = env(website);
        const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
        expect(response.status).toBe(200);
        expect(response.headers.get('Location')).toBeNull();
        const expectedBinding = path.startsWith('/support') ? runtime.SSR_WORKSPACE : runtime.SSR_PUBLIC;
        expect(expectedBinding?.fetch).toHaveBeenCalledOnce();
      });
    }
    it(`serves crawler metadata on ${host} from the brand domain`, async () => {
      const ssrPublic: WorkerServiceBinding = {
        fetch: vi.fn(async (input: RequestInfo | URL) => {
          const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
          if (path === '/robots.txt') {
            return new Response(`User-agent: ClaudeBot\nDisallow: /*\n\nSitemap: https://${host}/sitemap.xml\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
          }
          return new Response(`<urlset><url><loc>https://${host}/privacy</loc></url></urlset>`, { headers: { 'Content-Type': 'application/xml' } });
        }),
      };
      const runtime = env({ ...website, SSR_PUBLIC: ssrPublic });
      const robots = await worker.fetch(new Request(`https://${host}/robots.txt`), runtime);
      const sitemap = await worker.fetch(new Request(`https://${host}/sitemap.xml`), runtime);

      expect(robots.status).toBe(200);
      expect(robots.headers.get('Content-Type')).toContain('text/plain');
      expect(robots.headers.get('Location')).toBeNull();
      expect(robots.headers.get('X-Frontend-Route')).toBe('ssr-public');
      expect(await robots.text()).toContain(`Sitemap: https://${host}/sitemap.xml`);

      expect(sitemap.status).toBe(200);
      expect(sitemap.headers.get('Content-Type')).toContain('application/xml');
      expect(sitemap.headers.get('Location')).toBeNull();
      expect(await sitemap.text()).toContain(`<loc>https://${host}/privacy</loc>`);
      expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledTimes(2);
      expect(runtime.SSR_WORKSPACE?.fetch).not.toHaveBeenCalled();
    });
    it(`supports metadata HEAD requests on ${host}`, async () => {
      const runtime = env({ ...website, SSR_PUBLIC: binding(new Response(null, { headers: { 'Content-Type': 'application/xml' } })) });
      const response = await worker.fetch(new Request(`https://${host}/sitemap.xml`, { method: 'HEAD' }), runtime);

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toContain('application/xml');
      expect(await response.text()).toBe('');
    });
    // Company verification reviewers follow product links from the brand
    // homepage; every public page must render on the brand domain itself.
    for (const [path, binding] of [
      ['/products/xworkmate', 'SSR_PUBLIC'],
      ['/products/xconnect', 'SSR_PUBLIC'],
      ['/prices', 'SSR_PUBLIC'],
      ['/company', 'SSR_PUBLIC'],
      ['/docs', 'SSR_CONTENT'],
      ['/blogs/some-post', 'SSR_CONTENT'],
      ['/download', 'SSR_CONTENT'],
      ['/support/discussions', 'SSR_WORKSPACE'],
    ] as const) {
      it(`serves public page ${host}${path} on the brand domain`, async () => {
        const runtime = env(website);
        const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
        expect(response.status).toBe(200);
        expect(response.headers.get('Location')).toBeNull();
        expect(runtime[binding]?.fetch).toHaveBeenCalledOnce();
      });
    }
    it(`does not turn a protocol-relative path on ${host} into an off-site redirect`, async () => {
      const runtime = env(website);
      const response = await worker.fetch(new Request(`https://${host}//evil.example/path`), runtime);
      expect(response.headers.get('Location')).toBeNull();
    });
    it(`lists public product pages in the ${host} sitemap`, async () => {
      const xml = `<urlset><url><loc>https://${host}/products/xworkmate</loc></url><url><loc>https://${host}/blogs/new-post</loc></url></urlset>`;
      const runtime = env({ ...website, SSR_PUBLIC: binding(new Response(xml, { headers: { 'Content-Type': 'application/xml' } })) });
      const response = await worker.fetch(new Request(`https://${host}/sitemap.xml`), runtime);
      expect(await response.text()).toBe(xml);
      expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
    });
    for (const path of ['/llms.txt', '/llms-full.txt', '/auth.md', '/products/xworkmate.md', '/products/xconnect.en.md']) {
      it(`serves generated discovery ${host}${path} through the public build`, async () => {
        const runtime = env({ ...website, PAGES_ORIGIN_PRODUCTS: 'https://old-products.example.test' });
        const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
        expect(response.status).toBe(200);
        expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
        expect(response.headers.get('Location')).toBeNull();
        if (path.endsWith('.md')) {
          expect(response.headers.get('Content-Type')).toContain('text/markdown');
          expect(response.headers.get('Vary')).toContain('Accept');
        }
      });
    }
    // Browser account and console routes redirect 307 (no-store) to VPS console.svc.plus.
    for (const path of ['/login', '/login?next=%2Fpanel', '/register', '/email-verification?token=abc', '/account-recovery', '/email/verify', '/account-deletion', '/logout', '/panel', '/panel/billing', '/dashboard', '/referrals', '/referrals/history']) {
      it(`redirects browser auth/console route ${host}${path} to VPS console.svc.plus`, async () => {
        const runtime = env(website);
        const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
        expect(response.status).toBe(307);
        expect(response.headers.get('Location')).toBe(`https://console.svc.plus${path}`);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(runtime.API_AUTH?.fetch).not.toHaveBeenCalled();
        expect(runtime.SSR_AUTH?.fetch).not.toHaveBeenCalled();
        expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
        expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
      });
    }
    // Non-public APIs and auth/console boundary assets stay off brand domains with 421.
    for (const path of ['/api/auth/session', '/api/auth/referrals', '/api/users', '/_edge/auth/login', '/_edge/console/app.js']) {
      it(`rejects ${host}${path} with 421 on the brand domain`, async () => {
        const runtime = env(website);
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('upstream must not be called'));
        try {
          const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
          expect(response.status).toBe(421);
          expect(response.headers.get('Cache-Control')).toBe('no-store');
          expect(runtime.API_AUTH?.fetch).not.toHaveBeenCalled();
          expect(runtime.SSR_AUTH?.fetch).not.toHaveBeenCalled();
          expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
          expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
          expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
    for (const path of ['/ai-workspace', '/xworkmate', '/cloud_iac', '/editor']) {
      it(`keeps public service ${host}${path} on the brand domain`, async () => {
        const runtime = env(website);
        const response = await worker.fetch(new Request(`https://${host}${path}`), runtime);
        expect(response.status).toBe(200);
        expect(response.headers.get('Location')).toBeNull();
        expect(runtime.SSR_WORKSPACE?.fetch).toHaveBeenCalledOnce();
      });
    }
  }
  it('retains homepage boundary assets', async () => {
    const runtime = env(website);
    const response = await worker.fetch(new Request('https://www.xworktech.com/_edge/public/_next/static/app.js'), runtime);
    expect(response.status).toBe(200);
    expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
  });
  it('retains homepage marketing images', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('image'));
    try {
      const response = await worker.fetch(new Request('https://www.xworktech.com/marketing/home-editions/web-zh.png'), env(website));
      expect(response.status).toBe(200);
      expect(response.headers.get('Location')).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });
  it('does not send API mutations or Server Actions to the platform', async () => {
    for (const path of ['/', '/api/auth/login', '/panel', '/api/openclaw/assistant']) {
      const runtime = env(website);
      const response = await worker.fetch(new Request(`https://www.xworktech.com${path}`, { method: 'POST', body: '{}' }), runtime);
      expect(response.status).toBe(421);
      expect(runtime.API_AUTH?.fetch).not.toHaveBeenCalled();
      expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
    }
  });
  it('keeps public workspace APIs on the brand domain', async () => {
    for (const path of ['/api/ai-workspace/free', '/api/xworkmate/bridge']) {
      const runtime = env(website);
      const response = await worker.fetch(new Request(`https://www.xworktech.com${path}`, { method: 'POST', body: '{}' }), runtime);
      expect(response.status).toBe(200);
      expect(response.headers.get('Location')).toBeNull();
      expect(runtime.SSR_WORKSPACE?.fetch).toHaveBeenCalledOnce();
    }
  });
  it('leaves platform dispatch unchanged', async () => {
    const runtime = env(website);
    const response = await worker.fetch(new Request('https://svc.plus/panel'), runtime);
    expect(response.status).toBe(200);
    expect(runtime.SSR_CONSOLE?.fetch).toHaveBeenCalledOnce();
  });
  it('fails closed when CONSOLE_ORIGIN is misconfigured', async () => {
    const emptyRes = await worker.fetch(new Request('https://www.xworktech.com/login'), env({ ...website, CONSOLE_ORIGIN: '' }));
    expect(emptyRes.status).toBe(500);
    const httpRes = await worker.fetch(new Request('https://www.xworktech.com/login'), env({ ...website, CONSOLE_ORIGIN: 'http://console.svc.plus' }));
    expect(httpRes.status).toBe(500);
    const loopRes = await worker.fetch(new Request('https://www.xworktech.com/login'), env({ ...website, CONSOLE_ORIGIN: 'https://xworktech.com' }));
    expect(loopRes.status).toBe(500);
  });
});

describe('www legacy marketing redirects', () => {
  it.each(['GET', 'HEAD'])('redirects %s before dispatch with only bounded campaign parameters', async method => {
    const runtime = env();
    const url = new URL('https://www.svc.plus/?utm_source=a%26b&utm_source=second&utm_medium=email&utm_campaign=launch&utm_content=hero&utm_term=one+two&token=private&next=https://example.org');
    const response = await worker.fetch(new Request(url, { method, headers: { Accept: 'text/markdown' } }), runtime);
    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe('https://xworktech.com/?utm_source=a%26b&utm_medium=email&utm_campaign=launch&utm_content=hero&utm_term=one+two');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.body).toBeNull();
    expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
  });

  it.each(['GET', 'HEAD'])('redirects confirmed marketing pages for %s', async method => {
    for (const path of ['/about', '/company/', '/products/xconnect', '/blogs/news', '/docs/guide',
      '/download', '/pricing', '/blog/news.en', '/xcloudflow', '/xscopehub', '/xconnect', '/global-mesh', '/support/discussions', '/blogs/topic/article.zh', '/blogs/topic/article.en',
      ...['about', 'company', 'contact', 'privacy', 'terms', 'support', 'products', 'prices', 'referral', 'download', 'docs', 'blogs'].flatMap(name => [`/${name}`, `/${name}/example`])]) {
      const runtime = env();
      const response = await worker.fetch(new Request(`https://www.svc.plus${path}?utm_source=test&code=secret`, { method }), runtime);
      expect(response.status, path).toBe(307);
      expect(response.headers.get('Location'), path).toBe('https://xworktech.com/?utm_source=test');
      expect(response.headers.get('Cache-Control'), path).toBe('private, no-store');
      expect(response.body, path).toBeNull();
    }
  });

  it.each(['GET', 'HEAD'])('preserves non-marketing public/discovery paths for %s', async method => {
    const paths = [
      ['/.well-known/security.txt', 'ssr-public'], ['/llms.txt', 'ssr-public'], ['/auth.md', 'ssr-public'],
      ['/products/xconnect.md', 'ssr-public'], ['/robots.txt', 'ssr-public'], ['/sitemap.xml', 'static'],
      ['/api/auth/session', 'api'], ['/api/connectors/google-drive/callback', 'api'],
      ['/products/xconnect/callback', 'ssr-public'], ['/products/xconnect/oauth/callback', 'ssr-public'],
      ['/products/.well-known/openid-configuration', 'ssr-public'], ['/products/api/status', 'ssr-public'],
      ['/products/asset.js', 'static'], ['/download/client.zip', 'ssr-content'],
      ['/products/login', 'ssr-public'], ['/products/register', 'ssr-public'], ['/products/webhook', 'ssr-public'],
      ['/products/return', 'ssr-public'], ['/products/assets/icon', 'ssr-public'], ['/products/static/icon', 'ssr-public'],
      ['/products/_edge/test', 'ssr-public'], ['/products/_next/test', 'ssr-public'], ['/products/example.EN', 'ssr-public'],
      ['/cloud_iac', 'ssr-workspace'], ['/github', 'ssr-public'],
      ['/services', 'ssr-public'], ['/services/openclaw', 'ssr-public'], ['/services/insight', 'ssr-public'],
      ['/aboutness', 'ssr-public'], ['/unknown', 'ssr-public'],
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('upstream'));
    try {
      for (const [path, route] of paths) {
        const response = await worker.fetch(new Request(`https://www.svc.plus${path}`, { method }), env());
        expect(response.headers.get('X-Frontend-Route'), path).toBe(route);
        expect(response.status, path).not.toBe(307);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each(['GET', 'HEAD'])('redirects www.svc.plus browser auth/console routes (%s) to VPS console.svc.plus with 307 no-store', async method => {
    const paths = [
      '/login',
      '/login?next=%2Fpanel',
      '/register',
      '/register/complete?code=123',
      '/email-verification?token=xyz',
      '/account-recovery',
      '/account-recovery/confirm?token=abc',
      '/email/verify?code=123',
      '/account-deletion',
      '/logout',
      '/panel',
      '/panel/account?tab=security',
      '/dashboard',
      '/dashboard/cms',
      '/referrals',
      '/referrals/history',
    ];
    for (const path of paths) {
      const runtime = env();
      const response = await worker.fetch(new Request(`https://www.svc.plus${path}`, { method }), runtime);
      expect(response.status, path).toBe(307);
      expect(response.headers.get('Location'), path).toBe(`https://console.svc.plus${path}`);
      expect(response.headers.get('Cache-Control'), path).toBe('no-store');
      expect(runtime.SSR_AUTH?.fetch).not.toHaveBeenCalled();
      expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
      expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
    }
  });

  it('pins www.svc.plus /api/* away from CF Workers and retired accounts-serverless-prod to VPS accounts.svc.plus', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    try {
      const cases = [
        ['GET', '/api/auth/session'],
        ['POST', '/api/auth/login'],
        ['GET', '/api/v1/auth/session'],
        ['GET', '/api/account/policy'],
        ['GET', '/api/connectors/google-drive/callback?code=abc'],
        ['GET', '/api/users'],
      ] as const;

      for (const [method, path] of cases) {
        fetchSpy.mockClear();
        const runtime = env({ API_ORIGIN: 'https://accounts-serverless-prod.svc.plus' });
        const response = await worker.fetch(
          new Request(`https://www.svc.plus${path}`, {
            method,
            headers: { Cookie: 'xc_session=test' },
            body: method === 'POST' ? '{}' : undefined,
          }),
          runtime,
        );

        expect(response.status, path).toBe(200);
        expect(response.headers.get('X-Frontend-Route'), path).toBe('api');
        expect(runtime.SSR_AUTH?.fetch).not.toHaveBeenCalled();
        expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
        expect(runtime.API_AUTH?.fetch).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenCalledOnce();
        const forwarded = fetchSpy.mock.calls[0][0] as Request;
        expect(forwarded.url, path).toBe(`https://accounts.svc.plus${path}`);
        expect(forwarded.headers.get('X-Forwarded-Host')).toBe('www.svc.plus');
        expect(forwarded.headers.get('X-Forwarded-Proto')).toBe('https');
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('defaults www.svc.plus /api/* to VPS accounts.svc.plus even if API_ORIGIN is unset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('vps-api'));
    try {
      const runtime = env({ API_ORIGIN: undefined });
      const response = await worker.fetch(new Request('https://www.svc.plus/api/users'), runtime);
      expect(response.status).toBe(200);
      const forwarded = fetchSpy.mock.calls[0][0] as Request;
      expect(forwarded.url).toBe('https://accounts.svc.plus/api/users');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects /_edge/auth and /_edge/console on www.svc.plus with 421', async () => {
    for (const path of ['/_edge/auth/login.js', '/_edge/console/app.js']) {
      const runtime = env();
      const response = await worker.fetch(new Request(`https://www.svc.plus${path}`), runtime);
      expect(response.status, path).toBe(421);
      expect(runtime.SSR_AUTH?.fetch).not.toHaveBeenCalled();
      expect(runtime.SSR_CONSOLE?.fetch).not.toHaveBeenCalled();
    }
  });

  it('leaves non-read marketing requests on their original boundary', async () => {
    const response = await worker.fetch(new Request('https://www.svc.plus/blogs/news', { method: 'POST' }), env());
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-content');
  });

  it('drops empty and oversized values', async () => {
    const limit = 'a'.repeat(128);
    const response = await worker.fetch(new Request('https://www.svc.plus/?utm_source=&utm_medium=' + limit + '&utm_term=' + limit + 'b'), env());
    expect(response.headers.get('Location')).toBe('https://xworktech.com/?utm_medium=' + limit);
  });

  it.each([
    ['POST', 'www.svc.plus/'], ['GET', 'www.svc.plus.example.org/'],
    ['GET', 'svc.plus/'], ['GET', 'console.svc.plus/'], ['GET', 'xconnect.svc.plus/'], ['GET', 'xworktech.com/'],
  ])('leaves %s %s on its original boundary', async (method, path) => {
    const response = await worker.fetch(new Request('https://' + path, {
      method, headers: { 'X-Forwarded-Host': 'www.svc.plus' },
    }), env());
    expect(await response.text()).toBe('public');
  });
});

describe('agent readiness & markdown negotiation', () => {
  it.each(['GET', 'HEAD'])('serves /auth.md via ssr-public as text/markdown for %s', async (method) => {
    const runtime = env({
      SSR_PUBLIC: binding(new Response('# Auth Guide\n', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })),
    });
    const response = await worker.fetch(new Request('https://www.svc.plus/auth.md', { method }), runtime);

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Frontend-Route')).toBe('ssr-public');
    expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
    expect(response.headers.get('Vary')).toContain('Accept');
    expect(await response.text()).toBe(method === 'HEAD' ? '' : '# Auth Guide\n');
    expect(runtime.SSR_PUBLIC?.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['/products/xconnect', 'PAGES_ORIGIN_PRODUCTS', 'ssr-public', 'SSR_PUBLIC'],
    ['/blogs/edge-routing', 'PAGES_ORIGIN_BLOGS', 'ssr-content', 'SSR_CONTENT'],
    ['/docs/overview', 'PAGES_ORIGIN_DOCS', 'ssr-content', 'SSR_CONTENT'],
    ['/support/faq', 'PAGES_ORIGIN_SUPPORT', 'ssr-workspace', 'SSR_WORKSPACE'],
  ] as const)(
    'bypasses static_section (%s) when Accept: text/markdown is requested',
    async (path, originKey, expectedRoute, bindingKey) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('static Pages must be bypassed'));
      try {
        const runtime = env({
          [originKey]: 'https://static-section.pages.dev',
          [bindingKey]: binding(new Response('# Markdown\n', {
            status: 200,
            headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          })),
        });
        const response = await worker.fetch(
          new Request(`https://xworktech.com${path}`, {
            headers: { Accept: 'text/markdown, text/html;q=0.9' },
          }),
          runtime,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('X-Frontend-Route')).toBe(expectedRoute);
        expect(response.headers.get('Content-Type')).toContain('text/markdown');
        expect(response.headers.get('Vary')).toContain('Accept');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(runtime[bindingKey]?.fetch).toHaveBeenCalledOnce();
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('still uses static_section when text/markdown has q=0', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><body>Static HTML</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    );
    try {
      const runtime = env({ PAGES_ORIGIN_PRODUCTS: 'https://products.pages.dev' });
      const response = await worker.fetch(
        new Request('https://xworktech.com/products/xconnect', {
          headers: { Accept: 'text/html, text/markdown;q=0' },
        }),
        runtime,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('X-Frontend-Route')).toBe('static');
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(runtime.SSR_PUBLIC?.fetch).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('VPS fallback origin', () => {
  const fallbackOrigin = 'https://console-selfhost-prod-v6.svc.plus';

  it.each([404, 429, 500, 502, 503])(
    'falls back to VPS_FALLBACK_ORIGIN on primary status %d for safe GET requests',
    async (status) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<html><body>VPS Fallback</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      );
      try {
        const runtime = env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_PUBLIC: binding(new Response('primary failed', { status })),
        });
        const response = await worker.fetch(
          new Request('https://xworktech.com/products/xconnect?lang=en', {
            headers: { Accept: 'text/html' },
          }),
          runtime,
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe('<html><body>VPS Fallback</body></html>');
        expect(response.headers.get('X-Frontend-Route')).toBe('ssr-public');
        expect(response.headers.get('X-Frontend-Fallback')).toBe('vps');
        expect(response.headers.get('Vary')).toContain('Accept');
        expect(response.headers.get('Link')).toContain('rel="api-catalog"');
        expect(fetchSpy).toHaveBeenCalledOnce();
        const forwarded = fetchSpy.mock.calls[0][0] as Request;
        expect(forwarded.url).toBe(`${fallbackOrigin}/products/xconnect?lang=en`);
        expect(forwarded.headers.get('X-Forwarded-Host')).toBe('xworktech.com');
        expect(forwarded.headers.get('X-Forwarded-Proto')).toBe('https');
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('falls back to VPS_FALLBACK_ORIGIN on thrown primary error for GET and HEAD while preserving Accept: text/markdown', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const req = input as Request;
      return new Response(req.method === 'HEAD' ? null : '# VPS Markdown\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      });
    });
    try {
      for (const method of ['GET', 'HEAD'] as const) {
        fetchSpy.mockClear();
        const runtime = env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          PAGES_ORIGIN_PRODUCTS: 'https://products.pages.dev',
          SSR_PUBLIC: { fetch: vi.fn().mockRejectedValue(new Error('worker unavailable')) },
        });
        const response = await worker.fetch(
          new Request('https://xworktech.com/products/xconnect', {
            method,
            headers: { Accept: 'text/markdown' },
          }),
          runtime,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('X-Frontend-Fallback')).toBe('vps');
        expect(response.headers.get('Content-Type')).toContain('text/markdown');
        expect(response.headers.get('Vary')).toContain('Accept');
        const forwarded = fetchSpy.mock.calls[0][0] as Request;
        expect(forwarded.url).toBe(`${fallbackOrigin}/products/xconnect`);
        expect(forwarded.headers.get('X-Forwarded-Host')).toBe('xworktech.com');
        expect(forwarded.headers.get('X-Forwarded-Proto')).toBe('https');
        expect(forwarded.headers.get('Accept')).toBe('text/markdown');
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('falls back to VPS_FALLBACK_ORIGIN for discovery document /auth.md when SSR_PUBLIC returns 503', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('# VPS Auth Doc\n', { status: 200 }),
    );
    try {
      const runtime = env({
        VPS_FALLBACK_ORIGIN: fallbackOrigin,
        SSR_PUBLIC: binding(new Response('unavailable', { status: 503 })),
      });
      const response = await worker.fetch(new Request('https://www.svc.plus/auth.md'), runtime);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('# VPS Auth Doc\n');
      expect(response.headers.get('X-Frontend-Fallback')).toBe('vps');
      expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
      const forwarded = fetchSpy.mock.calls[0][0] as Request;
      expect(forwarded.url).toBe(`${fallbackOrigin}/auth.md`);
      expect(forwarded.headers.get('X-Forwarded-Host')).toBe('www.svc.plus');
      expect(forwarded.headers.get('X-Forwarded-Proto')).toBe('https');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('falls back to VPS_FALLBACK_ORIGIN when a static_section Pages origin returns 404', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('not found on pages', { status: 404 }))
      .mockResolvedValueOnce(new Response('<html><body>VPS Blog</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }));
    try {
      const runtime = env({
        PAGES_ORIGIN_BLOGS: 'https://blogs.pages.dev',
        VPS_FALLBACK_ORIGIN: fallbackOrigin,
      });
      const response = await worker.fetch(new Request('https://xworktech.com/blogs/new-post'), runtime);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<html><body>VPS Blog</body></html>');
      expect(response.headers.get('X-Frontend-Fallback')).toBe('vps');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect((fetchSpy.mock.calls[0][0] as Request).url).toBe('https://blogs.pages.dev/blogs/new-post');
      const fallbackReq = fetchSpy.mock.calls[1][0] as Request;
      expect(fallbackReq.url).toBe(`${fallbackOrigin}/blogs/new-post`);
      expect(fallbackReq.headers.get('X-Forwarded-Host')).toBe('xworktech.com');
      expect(fallbackReq.headers.get('X-Forwarded-Proto')).toBe('https');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('never falls back on non-safe methods (POST) or non-fallback statuses (403) or API routes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unexpected fallback', { status: 200 }));
    try {
      // POST must not replay to VPS fallback.
      const postRes = await worker.fetch(
        new Request('https://console.example.test/blogs/news', { method: 'POST', body: '{}' }),
        env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_CONTENT: binding(new Response('server error', { status: 503 })),
        }),
      );
      expect(postRes.status).toBe(503);
      expect(postRes.headers.get('X-Frontend-Fallback')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();

      // 403 must not fall back.
      const forbiddenRes = await worker.fetch(
        new Request('https://console.example.test/about'),
        env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_PUBLIC: binding(new Response('forbidden', { status: 403 })),
        }),
      );
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.headers.get('X-Frontend-Fallback')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Self-host loop prevention.
      const loopRes = await worker.fetch(
        new Request(`${fallbackOrigin}/about`),
        env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_PUBLIC: binding(new Response('missing', { status: 404 })),
        }),
      );
      expect(loopRes.status).toBe(404);
      expect(loopRes.headers.get('X-Frontend-Fallback')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns the primary status when VPS fallback also throws, or 502 when both throw', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('vps unreachable'));
    try {
      const primary503 = await worker.fetch(
        new Request('https://xworktech.com/about'),
        env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_PUBLIC: binding(new Response('primary 503', { status: 503 })),
        }),
      );
      expect(primary503.status).toBe(503);
      expect(primary503.headers.get('X-Frontend-Fallback')).toBeNull();

      const bothThrow = await worker.fetch(
        new Request('https://xworktech.com/about'),
        env({
          VPS_FALLBACK_ORIGIN: fallbackOrigin,
          SSR_PUBLIC: { fetch: vi.fn().mockRejectedValue(new Error('primary threw')) },
        }),
      );
      expect(bothThrow.status).toBe(502);
      expect(await bothThrow.json()).toMatchObject({ error: 'upstream_unreachable' });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('MCP discovery redirect and Next segment prefetch routing', () => {
  it('redirects GET/HEAD /mcp on brand hosts to /.well-known/mcp/server-card.json', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      for (const path of ['/mcp', '/mcp/']) {
        const response = await worker.fetch(
          new Request(`https://xworktech.com${path}`, { method }),
          env({ WEBSITE_HOSTS: 'xworktech.com' }),
        );
        expect(response.status).toBe(308);
        expect(response.headers.get('Location')).toBe('https://xworktech.com/.well-known/mcp/server-card.json');
      }
    }
  });
});
