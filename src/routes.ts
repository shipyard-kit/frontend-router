import type { FrontendRoute } from './types';

const STATIC_PREFIXES = ['/_next/', '/static/', '/assets/'] as const;
const IMMUTABLE_STATIC_PREFIXES = ['/_next/static/', '/static/', '/assets/'] as const;
const STATIC_DOCUMENTS = new Set(['/favicon.ico', '/robots.txt', '/sitemap.xml']);
const STATIC_EXTENSION = /\.(?:avif|css|gif|ico|jpe?g|js|map|png|svg|txt|webp|woff2?|xml)$/i;
// Next.js 15/16 App Router client segment prefetch payloads (e.g. __next._tree.txt)
// must stay on the same SSR boundary as their HTML page instead of falling into
// the generic .txt static asset rule when the section is not served statically.
const NEXT_SEGMENT_PREFETCH = /(?:^|\/)__next\.[^/]+\.txt$/;

const AUTH_PREFIXES = [
  '/login',
  '/register',
  '/email-verification',
  '/account-recovery',
  '/email',
  '/account-deletion',
  '/logout',
] as const;
// Authentication APIs are implemented by the Accounts gateway auth boundary,
// not the identity-page SSR Worker. Keep these ahead of the generic /api/*
// route so a Console request reaches the auth gateway service binding.
const AUTH_API_PREFIXES = ['/api/auth', '/api/v1/auth'] as const;
// These Portal BFF endpoints must reach the auth SSR Worker. They convert the
// Accounts response into browser cookies or a same-origin normalized session
// response instead of making the browser depend on the raw Accounts contract.
const MFA_BFF_PREFIX = '/api/auth/mfa';
// Browser-facing account flows are intentionally served by the Portal BFF.
// In particular, login exchanges an Accounts token for the Console's HttpOnly
// session cookie. Sending it straight to API_AUTH leaves the browser without
// xc_session, so the subsequent /panel navigation is redirected back to login.
const PORTAL_BFF_AUTH_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/register/send',
  '/api/auth/register/verify',
  '/api/auth/verify-email',
  '/api/auth/verify-email/send',
  '/api/auth/token/exchange',
  '/api/auth/session',
] as const;
// User-facing agent discovery also belongs to the Portal BFF. It translates
// the browser's HttpOnly account cookie into an explicit session header before
// calling Accounts; routing these paths to the generic API origin can produce
// a false `session token is invalid or expired` response for an otherwise
// authenticated Console session.
const PORTAL_BFF_AGENT_PATHS = ['/api/agent-server/v1/nodes', '/api/agent-server/v1/regional-pools', '/api/agent/nodes'] as const;
// Account usage, policy, and readiness reads are also Portal BFF handlers.
// They resolve the browser's HttpOnly session cookie before calling Accounts;
// sending them to the generic API origin makes an authenticated Console
// request look like an anonymous request to Accounts.
const PORTAL_BFF_ACCOUNT_PATHS = ['/api/account'] as const;
// Referral reads and settlement requests use the browser session cookie via
// Portal's authenticated BFF, before the generic Accounts auth gateway.
const PORTAL_BFF_REFERRAL_PATHS = ['/api/auth/referrals'] as const;
const PORTAL_BFF_XCONNECT_ZERO_PATHS = ['/api/xconnect-zero'] as const;
// Global Mesh dynamic node catalog and telemetry probes belong to the public
// portal boundary. Keep them on the public SSR boundary so anonymous storefront
// visitors and console mesh panels read live probe stats without Accounts Bearer auth.
const PORTAL_BFF_GLOBAL_MESH_PATHS = ['/api/global-mesh'] as const;
// Signed-in workspace entry points use same-origin session APIs. Keep them
// with the workspace SSR boundary so /ai-workspace and /xworkmate share one BFF.
const PORTAL_BFF_WORKSPACE_PATHS = ['/api/ai-workspace', '/api/xworkmate'] as const;
const CONTENT_PREFIXES = ['/blogs', '/docs', '/download'] as const;
const CONSOLE_PREFIXES = ['/panel', '/dashboard', '/referrals'] as const;
const WORKSPACE_PREFIXES = ['/ai-workspace', '/cloud_iac', '/editor', '/support', '/xworkmate'] as const;
const BOUNDARY_ASSET_ROUTES: ReadonlyArray<readonly [string, FrontendRoute]> = [
  ['/_edge/auth', 'ssr-auth'],
  ['/_edge/content', 'ssr-content'],
  ['/_edge/console', 'ssr-console'],
  ['/_edge/workspace', 'ssr-workspace'],
  ['/_edge/public', 'ssr-public'],
];

// Content sections that can be served as a prebuilt static site instead of by
// an SSR boundary. Order matters only for readability: the prefixes are
// disjoint.
export const STATIC_SECTIONS = ['blogs', 'docs', 'products', 'support'] as const;

export type StaticSection = (typeof STATIC_SECTIONS)[number];

const STATIC_SECTION_PREFIXES: ReadonlyArray<readonly [string, StaticSection]> = [
  ['/blogs', 'blogs'],
  ['/docs', 'docs'],
  ['/products', 'products'],
  ['/support', 'support'],
];

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function matchesAnyPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => matchesPrefix(pathname, prefix));
}

export function isStaticAsset(pathname: string): boolean {
  if (NEXT_SEGMENT_PREFETCH.test(pathname)) return false;
  return (
    STATIC_DOCUMENTS.has(pathname) ||
    STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ||
    STATIC_EXTENSION.test(pathname)
  );
}

/**
 * Only fingerprinted/static asset directories should receive long immutable
 * edge caching. HTML pages in `static_sections` must never be marked immutable
 * or forced through `cacheEverything`.
 */
export function isImmutableStaticAsset(pathname: string): boolean {
  return IMMUTABLE_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * The content section a path belongs to, or undefined when it belongs to none.
 * Whether that section is actually served statically depends on its origin
 * being configured; see `staticOriginFor` in index.ts.
 */
export function staticSectionForPath(pathname: string): StaticSection | undefined {
  if (matchesAnyPrefix(pathname, ['/api', '/_edge', '/_next'])) return undefined;
  return STATIC_SECTION_PREFIXES.find(([prefix]) => matchesPrefix(pathname, prefix))?.[1];
}

export function routeForPath(pathname: string): FrontendRoute {
  const boundaryRoute = BOUNDARY_ASSET_ROUTES.find(([prefix]) => matchesPrefix(pathname, prefix));
  if (boundaryRoute) return boundaryRoute[1];
  if (matchesPrefix(pathname, MFA_BFF_PREFIX)) return 'ssr-auth';
  if (PORTAL_BFF_AUTH_PATHS.some((path) => path === pathname)) {
    return 'ssr-auth';
  }
  if (PORTAL_BFF_AGENT_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-console';
  }
  if (['/api/operations/releases', '/api/operations/catalog', '/api/operations/plans', '/api/operations/mcp'].includes(pathname)) return 'ssr-console';
  if (PORTAL_BFF_ACCOUNT_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-console';
  }
  if (PORTAL_BFF_REFERRAL_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-console';
  }
  if (PORTAL_BFF_XCONNECT_ZERO_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-console';
  }
  // Anonymous activity dates/status are served by the public Portal BFF.
  if (pathname === '/api/referrals/campaign') return 'ssr-public';
  if (PORTAL_BFF_GLOBAL_MESH_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-public';
  }
  if (PORTAL_BFF_WORKSPACE_PATHS.some((path) => matchesPrefix(pathname, path))) {
    return 'ssr-workspace';
  }
  if (matchesAnyPrefix(pathname, AUTH_API_PREFIXES)) return 'api-auth';
  // Well-known endpoints (including /.well-known/security.txt) belong to the
  // public Portal SSR boundary even when their filename uses a static extension.
  if (matchesPrefix(pathname, '/.well-known')) return 'ssr-public';
  if (isStaticAsset(pathname)) return 'static';
  if (matchesPrefix(pathname, '/api')) return 'api';
  if (matchesAnyPrefix(pathname, AUTH_PREFIXES)) return 'ssr-auth';
  if (matchesAnyPrefix(pathname, CONTENT_PREFIXES)) return 'ssr-content';
  if (matchesAnyPrefix(pathname, CONSOLE_PREFIXES)) return 'ssr-console';
  if (matchesAnyPrefix(pathname, WORKSPACE_PREFIXES)) return 'ssr-workspace';
  return 'ssr-public';
}
