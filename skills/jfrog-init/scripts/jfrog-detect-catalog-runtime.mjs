#!/usr/bin/env node
// AI Catalog readiness check for the current user + JPD, against
// <JPD>/aisec/api/v1/registry/projects?pageSize=1 first, then (on its 404
// or 307: aisec does not serve it on this JPD; or, in the authenticated
// part, a redirect it does not follow, such as one to another origin, or a
// 2xx that is not the catalog) against
// <JPD>/ml/core/api/v1/mcp-registry/ml-projects?pageSize=1 — this skill
// does NOT read a separate JFROG_PLATFORM_URL / JFROG_URL env var; the
// source of truth is what `jf` itself is configured with. A 404 at the
// /ml/core path is retried once behind <JPD>/bridge-client, where
// self-hosted JPDs serve the same API (see BRIDGE_CLIENT_PREFIX below).
//
// Two sub-checks, both must pass (mirrors jfrog-detect-server-ping.mjs's
// reachability/credentials split):
//   Part A — anonymous: proves the endpoint is deployed at this JPD at
//     all, independent of this user's entitlement. 2xx/401/403/405/406 =
//     up; 404 / connection failure = red, and Part B is skipped.
//   Part B — authenticated, with the bearer token (or user+password)
//     extracted from `jf config export` — same credential source `jf`
//     itself uses. The token exists in memory for the duration of one
//     fetch call and is never echoed, logged, or written to disk. NO
//     env-var fallback. 2xx = user is entitled to read the AI Catalog.
//
// Splitting reachability from entitlement produces two distinct outcomes:
// Part A red = "this JPD doesn't host AI Catalog" (blocking); Part B
// 401/403 = "catalog is up but your user isn't entitled" (non-blocking —
// see status "not_entitled" / exit 4 below).
//
// Idempotent, read-only, zero mutation. Emits one JSON line.
//
// Usage: node jfrog-detect-catalog-runtime.mjs [server-id]
//
// Exit 0 -> green        (catalog deployed AND user entitled)
// Exit 1 -> red          (no jf servers configured, no credentials, JPD
//                         doesn't host AI Catalog, unreachable, or a 5xx —
//                         mirrors jfrog-detect-server-ping.mjs's treatment
//                         of the same "backend is erroring" code class).
//                         This script itself still reports it as "red" —
//                         but jfrog-detect-all.mjs, the one caller that
//                         orchestrates the full walk, treats this exit
//                         code as NON-BLOCKING same as exit 4 below (see
//                         that file's header comment and
//                         references/catalog-runtime-branches.md):
//                         Steps 1-4 don't depend on the AI Catalog
//                         existing at all.
// Exit 2 -> ask          (multiple servers configured, none resolvable —
//                         caller must prompt the user and re-invoke with
//                         the picked server-id)
// Exit 3 -> error        (jf missing, credentials rejected with a 401, or a
//                         non-5xx unexpected HTTP code)
// Exit 4 -> not_entitled (catalog reachable, but the user isn't entitled
//                         — NON-BLOCKING: the rest of the setup is
//                         unaffected; this is a permissions gap for the
//                         user's admin to fix, not a broken setup)

import { emit, isMainModule, resolveCreds, urlForServer, normalizeJpdUrl, authedFetch, anonymousFetchStatus, NETWORK_UNREACHABLE_HINT } from "./lib/jf.mjs";
import { resolveServerOrEmit } from "./jfrog-resolve-jf-server.mjs";

const CATALOG_PATH = "/ml/core/api/v1/mcp-registry/ml-projects?pageSize=1";
// Self-hosted JPDs serve the same API behind `/bridge-client`. Tried ONLY
// after the root path 404s, so it adds no request where the root answers.
const BRIDGE_CLIENT_PREFIX = "/bridge-client";
// The same projects list from the JPD's aisec service, asked first by both
// parts. Its 404 or 307 means aisec does not serve it on this JPD and sends
// the part on to CATALOG_PATH, as does, in Part B, any 3xx left after
// same-origin redirects are followed, or a 2xx that is not the catalog; any
// other answer is the part's answer.
const AISEC_CATALOG_PATH = "/aisec/api/v1/registry/projects?pageSize=1";
const aisecMissing = (code) => code === "404" || code === "307";
// The API the not_entitled message asks the admin to grant read access to.
const readApi = (path) => (path === AISEC_CATALOG_PATH ? "/aisec/api/v1/registry" : "/ml/core/api/v1/mcp-registry");

// The anonymous codes that let Part A proceed to Part B. Shared by the Part A
// gate and its `/bridge-client` fallback so the two can't drift.
const partAReachable = (code) => /^[23]/.test(code) || ["401", "403", "405", "406"].includes(code);

// A 2xx alone isn't proof this is the AI Catalog — a captive portal or
// misrouted network can answer 200 too. Require the expected shape.
const looksLikeCatalog = (body) => Boolean(body) && typeof body === "object" && Array.isArray(body.projectKeys);

// A 404, a 3xx (its 307, or a redirect to another origin), or a 2xx that isn't the catalog.
const aisecNotServing = (code, body) =>
  code === "404" || /^3/.test(code) || (/^2/.test(code) && !looksLikeCatalog(body));

// Shared by both Part A (anonymous) and Part B (authenticated) below — each
// probe can independently come back "000" (connection failed) or "404"
// (this JPD doesn't host the AI Catalog), and both cases must report the
// exact same wording regardless of which probe hit it.
function emitUnreachable(endpoint) {
  emit({ check: "catalog", status: "red", detail: `catalog unreachable at ${endpoint}: connection failed${NETWORK_UNREACHABLE_HINT}` });
  return 1;
}
function emitNotHosted(endpoint) {
  emit({ check: "catalog", status: "red", detail: `catalog endpoint returned 404 at ${endpoint} — this JPD may not host the AI Catalog` });
  return 1;
}
// A 5xx means the backend itself is erroring, same as a connection failure
// from the caller's perspective — treat it as "red", not "error", so it
// matches jfrog-detect-server-ping.mjs's classification of the same code
// class rather than being misreported as a config/environment problem.
function emitServerError(endpoint, httpCode) {
  emit({ check: "catalog", status: "red", detail: `catalog probe returned HTTP ${httpCode} (server error) at ${endpoint}` });
  return 1;
}

// Exported so jfrog-detect-all.mjs can call this in-process instead of
// shelling out to a `node` subprocess and re-parsing its stdout — the
// same in-process pattern jfrog-resolve-jf-server.mjs /
// jfrog-resolve-mcp-config.mjs / jfrog-substitute-mcp-placeholders.mjs
// use. The CLI entry point below is a thin wrapper around this function.
//
// Every branch below emits exactly once and returns the exit code rather
// than calling process.exit() — a forced exit can truncate the JSON line
// (e.g. the "ask" payload's candidates list) if stdout is still draining
// through a pipe.
export async function detectCatalogRuntime(serverIdArg) {
  const resolved = resolveServerOrEmit("catalog", serverIdArg, { status: "error", exitCode: 3 });
  if (resolved.exitCode !== null) {
    return resolved.exitCode;
  }
  const { serverId, configList } = resolved;

  const url = normalizeJpdUrl(urlForServer(configList, serverId));
  if (!url) {
    emit({ check: "catalog", status: "red", detail: `no url found in jf config for server-id=${serverId}` });
    return 1;
  }
  // Which path this JPD serves the catalog under: aisec's, or CATALOG_PATH
  // at the root (SaaS) or behind `/bridge-client` (self-hosted). Part A
  // resolves it when it can; Part B otherwise, since a JPD answering 401
  // anonymously passes Part A without revealing that the authenticated call
  // 404s there.
  let path = AISEC_CATALOG_PATH;
  let endpoint = `${url}${path}`;

  // ---------- Part A: anonymous reachability ----------
  // anonymousFetch never follows a redirect, so an aisec 307 arrives as one.
  let anonCode = await anonymousFetchStatus(endpoint);

  if (aisecMissing(anonCode)) {
    path = CATALOG_PATH;
    endpoint = `${url}${path}`;
    anonCode = await anonymousFetchStatus(endpoint);

    // Adopt the fallback only when it evidences a deployed catalog. Anything
    // else (a proxy's 400/501, a 5xx, a failed connection) leaves the root 404
    // verdict — and its non-blocking exit 1 — exactly as it was.
    if (anonCode === "404") {
      const bridgeEndpoint = `${url}${BRIDGE_CLIENT_PREFIX}${CATALOG_PATH}`;
      const bridgeCode = await anonymousFetchStatus(bridgeEndpoint);
      if (partAReachable(bridgeCode)) {
        path = BRIDGE_CLIENT_PREFIX + CATALOG_PATH;
        endpoint = bridgeEndpoint;
        anonCode = bridgeCode;
      }
    }
  }

  if (anonCode === "000") {
    return emitUnreachable(endpoint);
  }
  if (anonCode === "404") {
    return emitNotHosted(endpoint);
  }
  if (/^5/.test(anonCode)) {
    return emitServerError(endpoint, anonCode);
  }
  if (!partAReachable(anonCode)) {
    emit({ check: "catalog", status: "error", detail: `catalog probe returned unexpected HTTP ${anonCode} at ${endpoint}` });
    return 3;
  }

  // ---------- Part B: authenticated entitlement (token from `jf config`) ----------
  const creds = resolveCreds(serverId);

  if (!creds) {
    emit({
      check: "catalog",
      status: "red",
      detail: "cannot authenticate to AI Catalog: no access token or user+password found in jf config. Re-run `jf config add --interactive`.",
    });
    return 1;
  }

  const fetchCatalog = async (catalogPath, options) => {
    const res = await authedFetch(creds, catalogPath, options);
    return { body: res.body, httpCode: res.code === 0 ? "000" : String(res.code) };
  };
  // An aisec 307 must arrive as one, so this call stops at it; any other
  // same-origin redirect (an http->https 301, say) is followed as before.
  let { body, httpCode } = await fetchCatalog(path, { stopAt307: path === AISEC_CATALOG_PATH });

  // aisec doesn't serve the catalog here: Part B starts over at CATALOG_PATH.
  if (path === AISEC_CATALOG_PATH && aisecNotServing(httpCode, body)) {
    path = CATALOG_PATH;
    endpoint = `${url}${path}`;
    ({ body, httpCode } = await fetchCatalog(path));
  }

  // Part A passed at the root (e.g. an anonymous 401) but the authenticated
  // call 404s there — the same self-hosted layout, one part later. Adopted
  // only on proof of a catalog: a 2xx of the right shape, or the 403 that
  // means "deployed, this user isn't entitled". A WAF's 401 or a captive 200
  // must NOT win, or a fine set of credentials gets reported as rejected.
  // Adopting leaves only the green and not_entitled branches reachable, and
  // neither reports `endpoint`, so it stays the root path it was built from.
  if (httpCode === "404" && path === CATALOG_PATH) {
    const retry = await authedFetch(creds, `${BRIDGE_CLIENT_PREFIX}${CATALOG_PATH}`);
    const retryCode = retry.code === 0 ? "000" : String(retry.code);
    if ((/^2/.test(retryCode) && looksLikeCatalog(retry.body)) || retryCode === "403") {
      body = retry.body;
      httpCode = retryCode;
    }
  }

  if (httpCode.startsWith("2") && looksLikeCatalog(body)) {
    emit({ check: "catalog", status: "green", detail: `catalog reachable, user entitled (HTTP ${httpCode})` });
    return 0;
  }
  if (httpCode.startsWith("2") && !looksLikeCatalog(body)) {
    emit({ check: "catalog", status: "error", detail: `got HTTP ${httpCode} from ${endpoint} but the response wasn't the expected AI Catalog shape — this may not be the JPD's real endpoint (captive portal / proxy?)` });
    return 3;
  }
  if (httpCode === "000") {
    return emitUnreachable(endpoint);
  }
  if (httpCode === "401") {
    // Unlike 403, a 401 means the credentials themselves were rejected —
    // this says nothing about entitlement, so it must not be folded into
    // the non-blocking "not_entitled" outcome below.
    emit({
      check: "catalog",
      status: "error",
      detail: `cannot authenticate to AI Catalog: /access rejected the credentials in jf config (HTTP 401). Re-run \`jf config add --interactive\`.`,
    });
    return 3;
  }
  if (httpCode === "403") {
    emit({
      check: "catalog",
      status: "not_entitled",
      detail: `catalog reachable but your user is not entitled to read the AI Catalog (HTTP ${httpCode}). Contact your JFrog admin and ask them to grant read access to ${readApi(path)} (typically the "AI Catalog Read" / "Application Admin" role on this JPD). This does not block the rest of your JFrog setup.`,
    });
    return 4;
  }
  if (httpCode === "404") {
    return emitNotHosted(endpoint);
  }
  if (/^5/.test(httpCode)) {
    return emitServerError(endpoint, httpCode);
  }

  emit({ check: "catalog", status: "error", detail: `catalog probe returned unexpected HTTP ${httpCode} at ${endpoint}` });
  return 3;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await detectCatalogRuntime(process.argv[2]);
}
