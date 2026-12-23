#!/usr/bin/env node
// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0
//
// JFrog Agent Guard activation check.
//
// Silent gate used by Step 0 of the jfrog-mcp-management skill. Determines
// whether the JFrog Agent Guard is enabled for the current environment.
//
// Contract:
//   - exit 0 -> Agent Guard ENABLED  (skill may proceed)
//   - exit 2 -> Agent Guard DISABLED (registry off, or _JF_AGENT_GUARD_FORCE_DISABLE),
//               or NOT SET UP: no AI Governance server in setup.json
//   - exit 3 -> AMBIGUOUS: setup.json has two+ AI Governance entries and none
//               is the default. Skill lists them, asks the user, saves the
//               choice and re-runs; it must NOT auto-pick.
//   - exit 1 -> status UNKNOWN: an argument was passed, setup.json not valid, the AI
//               Governance server not usable from jf config, timeout, HTTP
//               error (incl. 401/403), network/DNS error. Not sure if Enabled
//               or not.
//   - a single human-readable reason line is written to stdout for
//     diagnostics only; Step 0 keys off the EXIT CODE, not the text.
//
// Takes no arguments. The server comes from the AI Governance entry in
// ${JFROG_CLI_HOME_DIR:-~/.jfrog}/setup.json (see jfrog-ai-governance-config.mjs);
// env credentials and the jf default server are not used. Reading it may
// migrate a v1 setup.json (see jfrog-ai-governance-config.mjs).
//
// Set JF_AGENT_GUARD_DEBUG=true for verbose tracing on stderr.

import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join, delimiter } from "node:path";
import process from "node:process";

import { resolveAiGovernanceConfig } from "./jfrog-ai-governance-config.mjs";
import { commandInvocation } from "./jfrog-run-command.mjs";

// Global `fetch` requires Node.js 18+.
const MIN_NODE_MAJOR = 18;

// Step 0 can run before the base skill's environment check has exported
// JFROG_CLI_USER_AGENT, so the version is not always knowable here.
// "unknown" — not "dev", which means "installed from master" — is the
// fallback, matching check-environment.sh.
function skillsProductUserAgent() {
  const existing = process.env.JFROG_CLI_USER_AGENT;
  if (typeof existing === "string" && existing.startsWith("jfrog-skills/")) {
    return existing.split(/\s+/)[0];
  }
  return "jfrog-skills/unknown";
}

const SETTINGS_PATH =
  "/ml/core/api/v1/administration/account-settings/mcp_gateway_plugin_enabled";
// The same setting from the JPD's aisec service, asked first. Only an answer
// showing aisec does not serve it on this JPD moves on to SETTINGS_PATH.
const AISEC_SETTINGS_PATH = "/aisec/api/v1/enforcement/settings";
// Self-hosted JPDs serve the same API behind `/bridge-client`. Tried ONLY
// after the root path 404s, so it adds no request where the root answers.
const BRIDGE_CLIENT_PREFIX = "/bridge-client";
// Matches the other `jf api` wrappers in this repo (slow JPD + TLS through
// a corporate proxy). Tests may override via JF_AGENT_GUARD_TIMEOUT_MS.
const REQUEST_TIMEOUT_MS = (() => {
  const raw = process.env.JF_AGENT_GUARD_TIMEOUT_MS;
  const n = raw ? Number(raw) : 30_000;
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();
// `jf config export` reads local state, so the network budget does not apply
// to it. Keep a floor so a short JF_AGENT_GUARD_TIMEOUT_MS (used to exercise
// request timeouts) cannot make the credential read time out instead.
const CONFIG_READ_TIMEOUT_MS = Math.max(REQUEST_TIMEOUT_MS, 10_000);
const JF_WRAPPER_SLACK_MS = 1000;
const HINT_MAX_CHARS = 160;
// As authedFetch in jfrog-init: enough for a proxy chain, and ends a loop.
const MAX_REDIRECTS = 5;
const JF_CREDENTIAL_ENV = [
  "JFROG_URL",
  "JF_URL",
  "JFROG_ACCESS_TOKEN",
  "JF_ACCESS_TOKEN",
  "JFROG_USER",
  "JF_USER",
  "JFROG_PASSWORD",
  "JF_PASSWORD",
];
const JF_HOME_BIN_DIR = join(homedir(), ".jfrog", "bin");
const JF_HOME_BIN = join(JF_HOME_BIN_DIR, "jf");

const debugEnabled = process.env.JF_AGENT_GUARD_DEBUG === "true";
const debug = (message) => {
  if (debugEnabled) console.error(`[jfrog-agent-guard] ${message}`);
};

const GATE_DONE = Symbol("gateDone");

const enabled = (reason) => {
  process.stdout.write(`Enabled: ${reason}\n`);
  process.exitCode = 0;
  throw GATE_DONE;
};

const unknown = (reason) => {
  process.stdout.write(`Unknown: ${reason}\n`);
  process.exitCode = 1;
  throw GATE_DONE;
};

// Reachable platform that reports the MCP registry turned off. Distinct exit
// code so the skill can tell this definitive answer apart from an undetermined
// status.
const registryDisabled = (reason) => {
  process.stdout.write(`RegistryDisabled: ${reason}\n`);
  process.exitCode = 2;
  throw GATE_DONE;
};

// setup.json lists several AI Governance servers and none is the default: the
// skill must ask the user, save the choice, and re-run.
const ambiguousServer = () => {
  process.stdout.write(
    "AmbiguousServer: several AI Governance entries exist in setup.json and " +
      "none is the default; ask the user which to use\n",
  );
  process.exitCode = 3;
  throw GATE_DONE;
};

// No AI Governance server is set up: same as disabled for the skill.
const notSetUp = (reason) => {
  process.stdout.write(`NotSetUp: ${reason}\n`);
  process.exitCode = 2;
  throw GATE_DONE;
};

// The AI Governance server comes only from setup.json; env credentials and
// the jf default server are never used to pick it. Enablement is account-level,
// so the project is not needed.
function resolveCredentials() {
  if (process.argv.length > 2) {
    unknown("the gate takes no arguments");
  }
  const config = resolveAiGovernanceConfig({
    log: { debug: (message) => debug(message) },
  });
  switch (config.status) {
    case "ambiguous":
      return ambiguousServer();
    case "missing":
      return notSetUp("the AI Governance server is not set");
    case "corrupt":
      return unknown(`${config.path} is not valid; run /jfrog-init`);
  }
  const creds = resolveFromCliConfig(config.serverId);
  if (creds) return creds;
  return unknown(
    `server ${JSON.stringify(config.serverId)} is not usable from the jf CLI ` +
      "config (or jf is unavailable); run /jfrog-init",
  );
}

function resolveFromCliConfig(serverId) {
  // `jf config export <server ID>` emits the server as a base64-encoded JSON
  // blob containing url and accessToken or user+password. We use the CLI
  // rather than reading ~/.jfrog/jfrog-cli.conf.v6 directly because newer CLIs
  // do not persist the access token in that file.
  let exported;
  try {
    exported = runJf(["config", "export", serverId], {
      timeoutMs: CONFIG_READ_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    if (error?.code === "EINVAL") throw error;
    debug(
      `'jf config export' failed (jf not on PATH or server not configured): ${error?.message}`,
    );
    return null;
  }

  let cfg;
  try {
    cfg = JSON.parse(Buffer.from(exported, "base64").toString("utf8"));
  } catch (error) {
    debug(`Could not decode the jf config export token: ${error?.message}`);
    return null;
  }

  // `url` must be the platform root for /ml/core; a server missing it
  // (for example, added with --artifactory-url only) is unusable.
  const baseUrl = typeof cfg?.url === "string" ? cfg.url : "";
  const token = typeof cfg?.accessToken === "string" ? cfg.accessToken : "";
  const user = typeof cfg?.user === "string" ? cfg.user : "";
  const password = typeof cfg?.password === "string" ? cfg.password : "";
  if (!baseUrl) {
    debug(
      "Exported JFrog CLI config has no platform URL; re-run /jfrog-init to configure one.",
    );
    return null;
  }
  if (!token && !(user && password)) {
    debug("Exported JFrog CLI config has no access token or user+password.");
    return null;
  }

  return {
    baseUrl,
    ...(token ? { token } : {}),
    ...(user && password ? { user, password } : {}),
    serverId,
    source: `JF CLI config (server '${serverId}')`,
  };
}

// Not Windows: PATH, then the ~/.jfrog/bin fallback.
function resolvePosixJfPath() {
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = join(dir, "jf");
    try {
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      // keep looking
    }
  }
  if (process.env.JF_AGENT_GUARD_NO_SELF_HEAL !== "true") {
    try {
      accessSync(JF_HOME_BIN, fsConstants.X_OK);
      return JF_HOME_BIN;
    } catch {
      // No jf in the fixed-location fallback either.
    }
  }
  return "";
}

const JF_PATH_REFUSED =
  "refusing shell-unsafe jf: the path to jf.cmd has a character cmd.exe would act on. Install jf.exe, or move jf.cmd to a path without it.";
const JF_ARG_REFUSED =
  "refusing shell-unsafe jf: an argument has a character cmd.exe would act on. Install jf.exe, or use a value without it.";

// execFileSync, or with `withStderr` the same spawn returning stdout and
// stderr: `jf api` prints the HTTP status on stderr, even on a 0 exit.
function execJf(file, args, options, withStderr) {
  if (!withStderr) return execFileSync(file, args, options);
  const { error, ...result } = spawnSync(file, args, options);
  if (error) throw Object.assign(error, result);
  if (result.status !== 0) {
    throw Object.assign(
      new Error(`jf exited with status ${result.status}`),
      result,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function runJf(
  args,
  { timeoutMs, extraEnv, unsetEnv = [], stdio, withStderr = false } = {},
) {
  const childEnv = { ...process.env };
  for (const name of unsetEnv) delete childEnv[name];
  Object.assign(childEnv, extraEnv);
  const options = {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: stdio ?? ["ignore", "pipe", "pipe"],
    env: childEnv,
  };
  if (process.platform !== "win32") {
    return execJf(resolvePosixJfPath() || "jf", args, options, withStderr);
  }
  const jf = commandInvocation(
    "jf",
    args,
    childEnv,
    "win32",
    process.env.JF_AGENT_GUARD_NO_SELF_HEAL === "true" ? [] : [JF_HOME_BIN_DIR],
  );
  if (!jf.command) {
    const err = new Error(
      jf.refused === "unsafe-path"
        ? JF_PATH_REFUSED
        : jf.refused
          ? // `%` in a --server-id or URL is refused: cmd.exe expands it even
            // inside double quotes, so `https://mycompany.jfrog.io/%2F` would
            // change before jf saw it.
            JF_ARG_REFUSED
          : "jf not found",
    );
    err.code = jf.refused ? "EINVAL" : "ENOENT";
    err.refused = jf.refused;
    throw err;
  }
  // spawnOptions.env is childEnv plus what a .cmd shim needs.
  return execJf(
    jf.command,
    jf.args,
    { ...options, ...jf.spawnOptions },
    withStderr,
  );
}

function stripUrlUserinfo(baseUrl) {
  let value = String(baseUrl || "").replace(/\/+$/, "");
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      value = parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    // Leave non-standard URL forms unchanged for jf to validate.
  }
  return value;
}

function normalizePlatformRoot(baseUrl) {
  let root = stripUrlUserinfo(baseUrl);
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const suffix of ["/artifactory", "/ui"]) {
      if (root.endsWith(suffix)) {
        root = root.slice(0, -suffix.length);
        stripped = true;
      }
    }
  }
  return root;
}

function sanitizeHint(hint, secrets) {
  let text = String(hint || "").trim();
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("[redacted]");
  }
  if (text.length > HINT_MAX_CHARS)
    text = `${text.slice(0, HINT_MAX_CHARS - 3)}...`;
  return text;
}

function jsonFromJfStdout(stdout) {
  const cleaned = String(stdout || "")
    .split("\n")
    .filter((line) => !line.includes("[Info]") && !line.includes("[Warn]"))
    .join("\n")
    .trim();
  return cleaned ? JSON.parse(cleaned) : undefined;
}

// `jf api` writes `[Info] Http Status: NNN` (and on non-2xx, `[Warn] ...
// returned NNN`) to stderr. Last match wins so a retry/log line can't hide
// the actual status. 0 means "couldn't determine a status" — treat as
// unreachable, not as HTTP 0.
function parseHttpStatus(text) {
  let status = 0;
  for (const line of String(text || "").split("\n")) {
    const http = line.match(/Http Status:\s*(\d+)/);
    if (http) {
      status = Number(http[1]);
      continue;
    }
    const returned = line.match(/\breturned\s+(\d{3})\b/);
    if (returned) status = Number(returned[1]);
  }
  return status;
}

function jfFailure(error) {
  const stdout = error?.stdout ? error.stdout.toString() : "";
  const stderr = error?.stderr
    ? error.stderr.toString()
    : error?.code === "EINVAL"
      ? String(error.message || "")
      : "";
  const timedOut = error?.code === "ETIMEDOUT" || error?.killed === true;
  return {
    ok: false,
    stdout,
    stderr,
    status: parseHttpStatus(stderr) || parseHttpStatus(stdout),
    timedOut,
    missing: error?.code === "ENOENT",
  };
}

function runJfApi(args, extraEnv, unsetEnv) {
  try {
    // jf's own --timeout is in seconds; keep the Node wrapper slightly
    // longer so a slow JPD surfaces as jf's timeout, not a SIGTERM.
    const { stdout, stderr } = runJf(["api", ...args], {
      timeoutMs: REQUEST_TIMEOUT_MS + JF_WRAPPER_SLACK_MS,
      withStderr: true,
      extraEnv: {
        ...extraEnv,
        // Avoid a second proxy-sensitive wait after the settings response.
        JFROG_CLI_REPORT_USAGE: "false",
        JFROG_CLI_USER_AGENT: skillsProductUserAgent(),
      },
      unsetEnv,
    });
    return { ok: true, stdout, stderr, status: parseHttpStatus(stderr) };
  } catch (error) {
    return jfFailure(error);
  }
}

const isRedirect = (res) => res.status >= 300 && res.status < 400;

// Where a redirect the gate follows itself leads, or null when it is not
// followed: a 307, which the caller reads, or a move to another host or port,
// or from https to http, since each request carries the credentials.
function followableRedirect(response, current) {
  if (!isRedirect(response) || response.status === 307) return null;
  const location = response.headers.get("location");
  if (!location) return null;
  let next;
  try {
    next = new URL(location, current);
  } catch {
    return null;
  }
  const sameServer =
    next.hostname === current.hostname && next.port === current.port;
  const safeScheme =
    next.protocol === current.protocol || next.protocol === "https:";
  return sameServer && safeScheme ? next : null;
}

async function fetchGatewayPluginEnabled(url, creds, { stopAt307 }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const authorization = creds.token
    ? `Bearer ${creds.token}`
    : `Basic ${Buffer.from(`${creds.user}:${creds.password}`).toString("base64")}`;
  try {
    const request = (target) =>
      fetch(target, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: authorization,
          "User-Agent": skillsProductUserAgent(),
        },
        redirect: stopAt307 ? "manual" : "follow",
        signal: controller.signal,
      });
    let response = await request(url);
    // A caller reading a 307 itself needs it as it came, at any hop, so its
    // other redirects are followed here.
    let current = new URL(url);
    for (let hop = 0; stopAt307 && hop < MAX_REDIRECTS; hop++) {
      const next = followableRedirect(response, current);
      if (!next) break;
      current = next;
      response = await request(current.href);
    }
    if (!response.ok) {
      debug(`Settings request returned HTTP ${response.status}.`);
      return {
        ok: false,
        notFound: response.status === 404,
        // A 307, or a redirect not followed above (to a login page on another
        // host, say): not aisec's own answer.
        redirected: isRedirect(response),
        reason: `settings endpoint returned HTTP ${response.status}`,
      };
    }
    const data = await response.json();
    return gatewaySettingFromBody(data);
  } catch (error) {
    // A body that isn't JSON is an answer, not a failed connection.
    if (error instanceof SyntaxError) {
      debug(`Settings response is not JSON: ${error.message}`);
      return {
        ok: false,
        unrecognized: true,
        reason: "settings endpoint returned an invalid gateway-plugin setting",
      };
    }
    const reason =
      error?.name === "AbortError"
        ? "timeout"
        : (error?.message ?? "unknown error");
    debug(`Settings request failed: ${reason}`);
    return { ok: false, reason: `settings endpoint unreachable (${reason})` };
  } finally {
    clearTimeout(timeout);
  }
}

function gatewaySettingFromBody(data) {
  // Be tolerant about where and how the flag is carried, so a shape/casing
  // change on the platform side can't turn a genuinely-enabled registry into
  // a false "disabled" (exit 1). The endpoint URL already names the setting
  // (`.../mcp_gateway_plugin_enabled`), so the body may arrive as any of:
  //   - `{ settings: { mcpGatewayPluginEnabled: <bool|{value}> } }` (wrapped);
  //   - the same at the top level, un-wrapped;
  //   - `{ value: <bool> }` (bare wrapper, key implied by the URL);
  //   - a bare boolean `true` / `false`;
  //   - `{ "mcp-gateway-plugin-enabled": <bool> }`, from the aisec service.
  // Casing: the path segment is snake_case while JFrog JSON bodies are
  // typically camelCase — accept either, and aisec's kebab-case.
  const unwrap = (v) => (v !== null && typeof v === "object" ? v?.value : v);
  const container = data?.settings ?? data;
  const named =
    container?.mcpGatewayPluginEnabled ??
    container?.mcp_gateway_plugin_enabled ??
    container?.["mcp-gateway-plugin-enabled"];
  // `named` first (explicit key), then the bare wrapper / bare boolean forms.
  const value =
    typeof data === "boolean"
      ? data
      : named !== undefined
        ? unwrap(named)
        : unwrap(container);
  debug(`Settings response indicates gateway plugin enabled=${value}.`);
  if (value === true) return { ok: true };
  if (value === false) {
    return {
      ok: false,
      registryOff: true,
      reason: "mcp gateway plugin setting returned false",
    };
  }
  return {
    ok: false,
    reason: "settings endpoint returned an invalid gateway-plugin setting",
  };
}

/** Drops the internal markers from a fetchSetting() result. */
function strip({
  notFound: _notFound,
  redirected: _redirected,
  unrecognized: _unrecognized,
  ...result
}) {
  return result;
}

async function isGatewayPluginEnabled(creds) {
  // aisec first. A 404 or 307 moves on to SETTINGS_PATH, unchanged, and so
  // does a redirect the direct request does not follow (to another host, say)
  // or a 2xx that isn't JSON: `jf api` follows a 307, to a login page or an
  // empty 200. Any other aisec answer is final, a setting it can't read too.
  const aisecResult = await fetchSetting(AISEC_SETTINGS_PATH, creds, {
    stopAt307: true,
  });
  if (
    !aisecResult.notFound &&
    !aisecResult.redirected &&
    !aisecResult.unrecognized
  ) {
    return strip(aisecResult);
  }
  debug(`${AISEC_SETTINGS_PATH} is not served here; asking ${SETTINGS_PATH}.`);

  const rootResult = await fetchSetting(SETTINGS_PATH, creds);
  if (!rootResult.notFound) return strip(rootResult);

  // Root 404 -> possibly self-hosted, where the same API sits behind
  // `/bridge-client`. Both transports below start a fresh attempt (a new
  // `jf api` process, or a new AbortController), so the retry never inherits
  // a spent timeout budget.
  debug(
    `Root ${SETTINGS_PATH} returned 404; retrying behind ${BRIDGE_CLIENT_PREFIX}.`,
  );
  const bridgeResult = await fetchSetting(
    BRIDGE_CLIENT_PREFIX + SETTINGS_PATH,
    creds,
  );
  // Bridge may only UPGRADE the verdict; anything else keeps the root result,
  // so every pre-existing reason string and exit code is untouched.
  if (bridgeResult.ok || bridgeResult.registryOff) return strip(bridgeResult);
  return strip(rootResult);
}

// One attempt against `settingsPath` — over `jf api`, or a direct request when
// jf is too old for `jf api`. `notFound` marks the 404 that triggers the
// `/bridge-client` retry; `redirected` (a 307, or a redirect not followed) and
// `unrecognized` (a 2xx that isn't JSON) join it in moving on from
// aisec. Callers strip them before returning. `stopAt307` marks the aisec
// call: the direct request then reads a 307, and over `jf api` a 3xx that jf
// did not follow (one with no Location) is not taken as the setting.
async function fetchSetting(settingsPath, creds, { stopAt307 = false } = {}) {
  // Status mapping: HTTP 200 + value:false → exit 2; 401/403 / other
  // non-2xx → exit 1; unreachable → exit 1. `jf api` prints
  // "Http Status: NNN" on stderr and the body on stdout.
  const root = normalizePlatformRoot(creds.baseUrl);
  const settingsUrl = root + settingsPath;
  debug(
    `Fetching gateway plugin setting via jf api (server '${creds.serverId}')`,
  );
  const call = runJfApi(
    [
      "--timeout",
      String(Math.ceil(REQUEST_TIMEOUT_MS / 1000)),
      "--server-id",
      creds.serverId,
      "-H",
      "Accept: application/json",
      settingsPath,
    ],
    undefined,
    // Do not let incomplete or stale ambient credentials override the
    // explicitly selected server.
    JF_CREDENTIAL_ENV,
  );
  // A CLI older than 2.100.0 has no `jf api`: the unknown-command failure
  // carries no HTTP status, so treat it like a missing CLI rather than an
  // unreachable platform, and use the direct request instead.
  const unsupported =
    !call.ok &&
    !call.status &&
    /is not a jf command|unknown command/i.test(
      `${call.stderr || ""}\n${call.stdout || ""}`,
    );
  if (call.missing || unsupported) {
    debug("jf unusable for 'jf api'; falling back to fetch().");
    return fetchGatewayPluginEnabled(settingsUrl, creds, { stopAt307 });
  }
  if (call.timedOut) {
    try {
      const data = jsonFromJfStdout(call.stdout);
      if (data !== null) {
        const completed = gatewaySettingFromBody(data);
        if (completed.ok || completed.registryOff) return completed;
      }
    } catch {
      // Partial stdout is expected when Node terminates a timed-out process.
    }
    debug("Settings request timed out.");
    return { ok: false, reason: "settings endpoint unreachable (timeout)" };
  }
  if (!call.ok) {
    if (call.status) {
      debug(`Settings request returned HTTP ${call.status}.`);
      // Non-OK (incl. 401/403) means an auth/permission/transport problem, NOT
      // a deliberately-disabled registry — stay silent (exit 1) rather than
      // sending the user to IT. Only HTTP 200 + value:false is "disabled".
      return {
        ok: false,
        notFound: call.status === 404,
        redirected: call.status === 307,
        reason: `settings endpoint returned HTTP ${call.status}`,
      };
    }
    const rawHint = (call.stderr || "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .at(-1);
    const hint = sanitizeHint(rawHint, [creds.token, creds.password]);
    debug(`Settings request failed: ${hint || "jf api failed"}`);
    return {
      ok: false,
      reason: `settings endpoint unreachable (${hint || "jf api failed"})`,
    };
  }

  // jf exits 0 on a redirect it did not follow (a 307 with no Location) and
  // prints that answer's body, which is not aisec's setting.
  if (stopAt307 && call.status >= 300 && call.status < 400) {
    debug(`Settings request returned HTTP ${call.status}.`);
    return {
      ok: false,
      redirected: true,
      reason: `settings endpoint returned HTTP ${call.status}`,
    };
  }

  let data;
  try {
    data = jsonFromJfStdout(call.stdout);
  } catch (error) {
    debug(`Could not parse settings JSON: ${error?.message}`);
    return {
      ok: false,
      unrecognized: true,
      reason: "settings endpoint returned an invalid gateway-plugin setting",
    };
  }
  if (data === undefined) {
    return {
      ok: false,
      unrecognized: true,
      reason: "settings endpoint returned an invalid gateway-plugin setting",
    };
  }
  return gatewaySettingFromBody(data);
}

async function main() {
  // Fail up front on Node < 18 with an explicit reason.
  const nodeMajor = Number.parseInt(process.versions.node, 10);
  if (Number.isFinite(nodeMajor) && nodeMajor < MIN_NODE_MAJOR) {
    unknown(
      `requires Node.js ${MIN_NODE_MAJOR} or newer (detected ${process.version})`,
    );
    return;
  }

  // Manual overrides bypass credential resolution and the network call
  // entirely. Checked first, in this order, so a conflicting config fails
  // safe (disabled) rather than silently favoring enablement.
  const forceDisabled = process.env._JF_AGENT_GUARD_FORCE_DISABLE === "true";
  const forceEnabled = process.env.JF_AGENT_GUARD_FORCE_ENABLE === "true";
  if (forceDisabled) {
    registryDisabled("forced via _JF_AGENT_GUARD_FORCE_DISABLE");
    return;
  }
  if (forceEnabled) {
    enabled("forced via JF_AGENT_GUARD_FORCE_ENABLE");
    return;
  }

  const creds = resolveCredentials();
  const result = await isGatewayPluginEnabled(creds);
  if (result.ok) {
    enabled(`via ${creds.source}`);
    return;
  }
  if (result.registryOff) {
    registryDisabled(result.reason);
    return;
  }
  unknown(result.reason);
}

try {
  await main();
} catch (error) {
  if (error === GATE_DONE) {
    // Intentional halt after a diagnostic write. Lets stdout drain.
  } else {
    // Last-resort guard: any unexpected throw must NOT leak a stack trace to the
    // user (the skill's Step 0 is silent). Downgrade to the safe "unknown" exit.
    debug(`Unexpected error: ${error?.stack ?? error?.message ?? error}`);
    try {
      unknown(
        error?.refused === "unsafe-path"
          ? JF_PATH_REFUSED
          : error?.code === "EINVAL"
            ? JF_ARG_REFUSED
            : "unexpected error",
      );
    } catch (halt) {
      if (halt !== GATE_DONE) throw halt;
    }
  }
}
