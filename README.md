# Frontend Router

`frontend-router` is the active Cloudflare Worker edge router for `www.svc.plus` (proxied public edge traffic, legacy marketing `307` redirects to `xworktech.com`, and dynamic `/robots.txt` / `/llms.txt` / `/.well-known/*` discovery forwarding to `ssr-public`) and the shared serverless ingress contract for Console SSR boundaries. It is deliberately separate from [`edge-gateway`](https://github.com/shipyard-kit/edge-gateway): this Worker owns frontend dispatch, while `edge-gateway` owns API authentication, service routing, CORS, and failover.

## Current production role (`frontend-router-prod`)

- **Do not delete or archive while `www.svc.plus` is proxied through it.** It serves as the edge traffic steering layer in front of the public SSR Worker and keeps dynamic SEO/GEO endpoints aligned with Portal (VPS `prod-k3s-v6` remains the full-traffic fallback origin via optional `VPS_FALLBACK_ORIGIN`).
- Forwards `/robots.txt`, `/llms.txt`, `/llms-full.txt`, `/auth.md`, `/products/*.md`, and brand `/sitemap.xml` directly to `ssr-public` (with optional VPS fallback) so host-specific `Content-Signal`, private-path disallows, and Anthropic bot restrictions (`ClaudeBot`, `Claude-SearchBot`, `Claude-User`, `Claude-Agent`) stay single-sourced in Portal.
- Temporarily redirects (`307`, `private, no-store`) legacy `www.svc.plus` marketing page families to `https://xworktech.com/`.
- Pins browser auth and console routes (`/login*`, `/register*`, `/email-verification*`, `/account-recovery*`, `/email*`, `/account-deletion*`, `/logout*`, `/panel*`, `/dashboard*`, `/referrals*`) on `www.svc.plus` and brand hosts to VPS `https://console.svc.plus<pathname><search>` (`307`, `Cache-Control: no-store`), and repoints `/api/*` away from retired `accounts-serverless-prod.svc.plus` to VPS `https://accounts.svc.plus` (while rejecting non-public `/api/*` on brand hosts with `421`).
- Bypasses `static_sections` when `Accept: text/markdown` is requested, restricts `cacheEverything` + `immutable` to `/_next/static/*`, `/static/*`, and `/assets/*`, and preserves `Vary: Accept` and RFC 8288 `Link` headers on HTML responses.

## Request ownership

| Request | Target |
| --- | --- |
| `/_next/*`, `/static/*`, `/assets/*`, static documents and media | Cloudflare Pages through `PAGES_ORIGIN` |
| `/api/auth/*`, `/api/v1/auth/*` on the Console domain | `API_AUTH` Service Binding (`edge-gateway-auth`) |
| Other `/api/*` requests | Accounts Edge Gateway through `API_ORIGIN` |
| Auth pages | `SSR_AUTH` Service Binding |
| Content pages | `SSR_CONTENT` Service Binding |
| Console pages | `SSR_CONSOLE` Service Binding |
| Workspace pages | `SSR_WORKSPACE` Service Binding |
| Other UI pages | `SSR_PUBLIC` Service Binding |

## Statically published content sections

`/blogs`, `/docs`, `/products` and `/support` can each be served from a prebuilt
static site instead of their SSR boundary. A section is redirected there only
when its origin is configured, through GitOps
`spec.serverless.frontend_router.static_sections.<section>`:

| Declaration | Result |
| --- | --- |
| absent or empty | the section stays on its SSR boundary — this is the rollback |
| the shared Pages origin | served from the shared static site |
| a section-specific Pages origin | that section is published on its own cadence, independently of the others and of the main site |

The sections are prefix-matched, so a declared section takes every path beneath
it. Publish the section before declaring its origin.

The complete environment and migration contract is documented in [Console Frontend Router 与 Edge Gateway 目标架构及实施计划](https://github.com/shipyard-kit/knowledge/blob/main/docs/zh/frontend-edge-routing-target-architecture.md).

## Local development

```bash
cp .dev.vars.example .dev.vars
npm install
npm run check
npm run dev
```

`wrangler.toml` intentionally contains no production domain, Worker name suffix, origin, or Service Binding. The platform orchestrator must render them from GitOps at deployment time.

## GitOps deployment

`scripts/deploy_from_gitops.sh` is the only deployment entrypoint. It reads the rendered
`EdgeRoutingConfig` from `FRONTEND_ROUTER_CONFIG_FILE`, generates a temporary Wrangler config
with the five SSR Service Bindings, and deploys the named Worker. It deliberately does **not**
attach a Custom Domain; `platform-ops-toolkit` owns that later reconciliation step.

## Deployment boundary

Do not manually attach `console.svc.plus` to this Worker before the GitOps frontend-router contract and UAT canary are ready. Pages currently owns the Console custom domain; the migration must first deploy this Worker to a temporary UAT hostname and verify the static, SSR, API, and Cookie acceptance matrix.

## Brand domains

GitOps `frontend_router.website.hosts` declares homepage-only domains, rendered
as `WEBSITE_HOSTS`. They serve `/`, public legal/contact pages, homepage assets, and
brand-specific `/robots.txt` and `/sitemap.xml` in place. The generated sitemap only
lists the homepage and the public legal/support pages for the requested brand host.
Private account and API GET/HEAD paths redirect to `website.platform_origin`
(`PLATFORM_ORIGIN`) with the path and query preserved. Public workspace services
remain on the brand domain. Non-read requests return 421 without reaching a
service binding, so login/API mutations must be submitted directly to the platform.
The production contract uses xworktech.com and www.xworktech.com for the homepage,
and https://svc.plus for platform navigation. Unconfigured environments retain
the existing full frontend dispatch.

### Temporary legacy www marketing redirects

On `www.svc.plus`, GET and HEAD requests for the confirmed legacy marketing
page families listed in `LEGACY_MARKETING_PREFIXES` (and `/`) return a 307 to
`https://xworktech.com/`. Only the existing five bounded `utm_*` parameters
are forwarded; all other query parameters are discarded. Responses are
`private, no-store`. Other hosts and non-read methods retain their existing
routing. `/login` and `/register` continue to use the existing authentication
boundary. Discovery documents, files, auth/oauth/callback paths are excluded even inside a marketing family. Unknown paths remain on their
existing boundary; newly introduced marketing families require an explicit
addition and tests. Rolling back the router version restores the previous
homepage-only redirect.
