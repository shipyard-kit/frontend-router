#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_dir="$(mktemp -d)"
trap 'rm -rf "${test_dir}"' EXIT

mkdir -p "${test_dir}/bin"
artifact_file="${test_dir}/frontend-router-worker.js"
printf '%s\n' 'export default { fetch() { return new Response("artifact"); } };' >"${artifact_file}"
printf '%s\n' '{"schema_version":1,"tag":"daily-build-test","source_sha":"deadbeef"}' >"${test_dir}/release-metadata.json"
cat >"${test_dir}/routing.json" <<'EOF'
{
  "kind": "EdgeRoutingConfig",
  "metadata": {"mode": "serverless"},
  "spec": {
    "runtime": {"mode": "serverless"},
    "serverless": {
      "console_host": "console-cloudflare-uat.onwalk.net",
      "frontend_router": {
        "worker_name": "frontend-router-uat",
        "website": {"hosts": ["xworktech.com", "www.xworktech.com"], "platform_origin": "https://svc.plus"},
        "host": "console-cloudflare-uat.onwalk.net",
        "pages_origin": "https://ai-workspace-portal-uat.pages.dev",
        "api_origin": "https://accounts-cloudflare-uat.onwalk.net",
        "static_cache_ttl": 604800,
        "public_cache_ttl": 3600,
        "static_sections": {
          "blogs": "https://ai-workspace-portal-uat.pages.dev",
          "docs": "https://ai-workspace-docs-uat.pages.dev",
          "support": ""
        },
        "bindings": {
          "api_auth": "edge-gateway-auth-uat",
          "auth": "frontend-ssr-auth-uat",
          "content": "frontend-ssr-content-uat",
          "console": "frontend-ssr-console-uat",
          "workspace": "frontend-ssr-workspace-uat",
          "public": "frontend-ssr-public-uat"
        }
      }
    }
  }
}
EOF

cat >"${test_dir}/bin/npx" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

test "$1" = "wrangler"
test "$2" = "deploy"
test "$3" = "--config"
test "$5" = "--no-bundle"
cp "$4" "${MOCK_WRANGLER_CONFIG}"
EOF
chmod +x "${test_dir}/bin/npx"

pushd "${repo_root}" >/dev/null
PATH="${test_dir}/bin:${PATH}" \
MOCK_WRANGLER_CONFIG="${test_dir}/wrangler.json" \
CLOUDFLARE_API_TOKEN="test-token" \
CLOUDFLARE_ACCOUNT_ID="account-1" \
FRONTEND_ROUTER_CONFIG_FILE="${test_dir}/routing.json" \
FRONTEND_ROUTER_ARTIFACT_FILE="${artifact_file}" \
./scripts/deploy_from_gitops.sh >/dev/null
popd >/dev/null

jq -e --arg artifact_file "${artifact_file}" '
  .name == "frontend-router-uat"
  and .main == $artifact_file
  and .vars.PAGES_ORIGIN == "https://ai-workspace-portal-uat.pages.dev"
  and .vars.API_ORIGIN == "https://accounts-cloudflare-uat.onwalk.net"
  and .vars.WEBSITE_HOSTS == "xworktech.com,www.xworktech.com"
  and .vars.PLATFORM_ORIGIN == "https://svc.plus"
  and .vars.STATIC_CACHE_TTL == "604800"
  and .vars.PUBLIC_CACHE_TTL == "3600"
  and ([.services[].binding] | sort) == ["API_AUTH", "SSR_AUTH", "SSR_CONSOLE", "SSR_CONTENT", "SSR_PUBLIC", "SSR_WORKSPACE"]
' "${test_dir}/wrangler.json" >/dev/null

# Release metadata is a download-time verification asset, not Wrangler config
# scope. The deploy script must consume only the bundled JavaScript artifact.
jq -e '
  (has("release-metadata.json") | not)
  and (has("release_metadata") | not)
' "${test_dir}/wrangler.json" >/dev/null

# A declared section becomes its own origin var; sections may point at different
# Pages projects, and an empty declaration must not be rendered at all — an
# absent var is what keeps a section on its SSR boundary.
jq -e '
  .vars.PAGES_ORIGIN_BLOGS == "https://ai-workspace-portal-uat.pages.dev"
  and .vars.PAGES_ORIGIN_DOCS == "https://ai-workspace-docs-uat.pages.dev"
  and (has("vars") and (.vars | has("PAGES_ORIGIN_SUPPORT")) == false)
  and (.vars | has("PAGES_ORIGIN_PRODUCTS")) == false
  and (.vars | has("VPS_FALLBACK_ORIGIN")) == false
  and (.vars | has("CONSOLE_ORIGIN")) == false
' "${test_dir}/wrangler.json" >/dev/null

# Retired prod serverless api_origin must be repointed to VPS accounts.svc.plus,
# and optional vps_fallback_origin / console_origin must be rendered when set.
cat >"${test_dir}/routing-prod.json" <<'EOF'
{
  "kind": "EdgeRoutingConfig",
  "metadata": {"mode": "serverless"},
  "spec": {
    "runtime": {"mode": "serverless"},
    "serverless": {
      "console_host": "console-serverless-prod.svc.plus",
      "frontend_router": {
        "worker_name": "frontend-router-prod",
        "website": {"hosts": ["xworktech.com"], "platform_origin": "https://svc.plus"},
        "host": "console-serverless-prod.svc.plus",
        "console_origin": "https://console.svc.plus",
        "vps_fallback_origin": "https://console-selfhost-prod-v6.svc.plus",
        "pages_origin": "https://ai-workspace-portal-prod.pages.dev",
        "api_origin": "https://accounts-serverless-prod.svc.plus",
        "static_cache_ttl": 604800,
        "public_cache_ttl": 3600,
        "static_sections": {},
        "bindings": {
          "api_auth": "edge-gateway-auth-prod",
          "auth": "frontend-ssr-auth-prod",
          "content": "frontend-ssr-content-prod",
          "console": "frontend-ssr-console-prod",
          "workspace": "frontend-ssr-workspace-prod",
          "public": "frontend-ssr-public-prod"
        }
      }
    }
  }
}
EOF

pushd "${repo_root}" >/dev/null
PATH="${test_dir}/bin:${PATH}" \
MOCK_WRANGLER_CONFIG="${test_dir}/wrangler-prod.json" \
CLOUDFLARE_API_TOKEN="test-token" \
CLOUDFLARE_ACCOUNT_ID="account-1" \
FRONTEND_ROUTER_CONFIG_FILE="${test_dir}/routing-prod.json" \
FRONTEND_ROUTER_ARTIFACT_FILE="${artifact_file}" \
./scripts/deploy_from_gitops.sh >/dev/null
popd >/dev/null

jq -e '
  .name == "frontend-router-prod"
  and .vars.API_ORIGIN == "https://accounts.svc.plus"
  and .vars.CONSOLE_ORIGIN == "https://console.svc.plus"
  and .vars.VPS_FALLBACK_ORIGIN == "https://console-selfhost-prod-v6.svc.plus"
' "${test_dir}/wrangler-prod.json" >/dev/null

echo "deploy_from_gitops.test: PASS"
