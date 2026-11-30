// jfrog-telemetry.mjs — report plugin telemetry events to Wingman, the way
// the plugin install telemetry does: to the customer JPD (signed in through
// `jf api` when jf has a server for it, else anonymously, through the HTTPS
// proxy), else to the generic anonymous JPD.
//
// Public API — one function per event type; everything else is private:
//   reportSkillUsage({ skill, action, step?, outcome?, reason?, harness? })
//     One skill-usage event (`start`, `step` or `end`). Returns at once: the
//     send runs in a detached `node jfrog-telemetry.mjs --skill-usage-worker
//     <payload>` process. A skill starts reporting by adding its name to the
//     `jfrog-telemetry.mjs` line of dev/sync-scripts.txt.
//   node jfrog-telemetry.mjs report <skill> start
//   node jfrog-telemetry.mjs report <skill> step <step>
//   node jfrog-telemetry.mjs report <skill> end <outcome> [<step> [<reason>]]
//     The same event as a command, for a SKILL.md to run where none of the
//     skill's scripts runs (a run's start). Prints nothing and exits 0.
//   The plugin install telemetry (jfrog-agent-hooks) joins later by adding
//   `reportLifecycleEvent` here, on the same private sendTelemetry.
//
// Contract:
//   - Self-contained (Node built-ins only, Node 18). Copied verbatim into
//     skills by dev/sync-scripts.sh and, later, into jfrog-agent-hooks'
//     modules/core/ through its vendor pin (VENDOR.md). Never edit a copy:
//     change this file and sync again.
//   - The send is ported from jfrog-agent-hooks modules/core/
//     (telemetry-worker, telemetry-runner, proxy-fetch, jpd-get, jf-process,
//     and parts of agents-config, rewrite-mcp-json and logger). Until the
//     hooks switch to this file, a fix on one side belongs on the other too.
//   - Never throws to its caller and never writes to stdout. Each event the
//     worker handles leaves one info line in the hooks' log,
//     ~/.jfrog/logs/agent-hooks.log: sent, or why not (plus one when jf's
//     answer can't be read). reportSkillUsage writes a warning when it drops
//     an event or throws; a worker that fails to start is logged at debug
//     only. An opted-out skill-usage event writes nothing.
//   - Shares ~/.jfrog/telemetry/ with the hooks: install-id-v1.json (and its
//     install-id.lock) and backoff-<harness>-v1.json. Their names, shapes,
//     lock and atomic-write rules must not change: both sides read them.
//     Skill usage adds skill-run-<skill>-v1.json (the run ID).
//   - Reads no jf credential: the signed-in send goes through `jf api`.
//   - A skill-usage event carries only skill, action, step, outcome, reason,
//     run_id, install_id, harness, skills_version, plugin_version and os,
//     plus claimed_jpd_host on the generic route. skill, step and reason are
//     checked by format (as Wingman does), never against a list.
//
// Test hooks, honoured only with JFROG_TEST_HARNESS=1 (as in the hooks):
// JFROG_TEST_TELEMETRY_GENERIC_URL, JFROG_TEST_JF_DRIVER,
// JFROG_TEST_TELEMETRY_SPAWN_FAIL, JFROG_TEST_TELEMETRY_SPAWN_LOG,
// JFROG_TEST_TELEMETRY_DONE_FILE.
// JFROG_AGENT_HOOKS_LOG_FILE moves the log.

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

// The generic anonymous JPD, in the EU only, where events go when the
// customer JPD is unknown or can't take them. https only.
const GENERIC_JPD_URL = "https://pluginmetrics.jfrog.io";

const SEND_TIMEOUT_MS = 5_000;
// The authenticated attempt's share of the customer hop's 5 s.
const AUTH_ATTEMPT_MS = 3_000;
const LOCK_STALE_MS = 60_000;
const INSTALL_ID_WAIT_MS = 1_000;
const LOCK_POLL_MS = 50;
// After consecutive 429/5xx answers: 1 h, doubling up to 24 h.
const BACKOFF_BASE_MS = 60 * 60 * 1000;
const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const DEFAULT_USER_AGENT = "jfrog-skills";

const INSTALL_ID_FILE = "install-id-v1.json";
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// semver.org's recommended regex, as Wingman's routes validate versions.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// Where a plugin keeps its version, tried in this order from the folder the
// caller passes (the plugin root).
const PLUGIN_MANIFESTS = [
  ".claude-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".devin-plugin/plugin.json",
  "package.json",
];

const OS_BY_PLATFORM = { darwin: "darwin", linux: "linux", win32: "windows" };

// Test hooks, honoured only under the test harness gate.
function testHook(env, key) {
  return env.JFROG_TEST_HARNESS === "1" ? env[key] : undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// agents-conf.json: the admin's switches (hooks: agents-config.mjs)

/**
 * ~/.jfrog/agents-conf.json. A file that isn't there (as existsSync sees it,
 * like the hooks) is `{}` (telemetry on); one that exists but can't be read,
 * or isn't a JSON object, is `unreadable`: it may hold an admin's "off".
 * @returns {{ conf: Record<string, any>, unreadable: boolean }}
 */
function readAgentsConf() {
  const file = path.join(homedir(), ".jfrog", "agents-conf.json");
  if (!existsSync(file)) return { conf: {}, unreadable: false };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") {
      return { conf: parsed, unreadable: false };
    }
  } catch {
    /* fall through */
  }
  return { conf: {}, unreadable: true };
}

/** The `telemetry` section, or {} when absent or not an object. */
function telemetrySection(conf) {
  const section = conf.telemetry;
  return section && typeof section === "object" ? section : {};
}

/**
 * Whether telemetry is off: JF_AGENT_TELEMETRY_DISABLE=1, DO_NOT_TRACK=1,
 * `telemetry.enabled` false (or a string that lowercases to "false"), or an
 * agents-conf.json that can't be read. JFROG_CLI_REPORT_USAGE is deliberately
 * not read. Never throws.
 * @param {NodeJS.ProcessEnv} [env]
 */
function telemetryOptedOut(env = process.env) {
  try {
    if (env.JF_AGENT_TELEMETRY_DISABLE === "1" || env.DO_NOT_TRACK === "1") {
      return true;
    }
    const { conf, unreadable } = readAgentsConf();
    if (unreadable) return true;
    const enabled = telemetrySection(conf).enabled;
    return (
      enabled === false ||
      (typeof enabled === "string" && enabled.toLowerCase() === "false")
    );
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Log (hooks: logger.mjs): the same file and line layout, so the hooks' and
// this file's lines read as one log.

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 1000 };
const TRACE_ID = randomBytes(4).toString("hex");
let minLogLevel;

function fitCol(s, width) {
  if (s.length <= width) return s.padEnd(width);
  return `${s.slice(0, width - 1)}…`;
}

function formatKV(kv) {
  const parts = [];
  for (const [k, v] of Object.entries(kv)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    const escaped = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    parts.push(`${k}=${/[\s="']/.test(s) ? `"${escaped}"` : escaped}`);
  }
  return parts.length ? ` ${parts.join(" ")}` : "";
}

/**
 * Append one line to ~/.jfrog/logs/agent-hooks.log (or
 * JFROG_AGENT_HOOKS_LOG_FILE), at or above agents-conf `logLevel` (default
 * info). `fields.ide` fills the harness column. Never throws.
 * @param {"debug" | "info" | "warn" | "error"} level
 * @param {string} message
 * @param {Record<string, unknown>} [fields]
 */
function telemetryLog(level, message, fields = {}) {
  try {
    if (minLogLevel === undefined) {
      const configured = String(readAgentsConf().conf.logLevel ?? "");
      minLogLevel = LOG_LEVELS[configured.toLowerCase()] ?? LOG_LEVELS.info;
    }
    const num = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    if (num < minLogLevel || minLogLevel >= LOG_LEVELS.silent) return;
    const { ide, ...rest } = fields;
    const file =
      process.env.JFROG_AGENT_HOOKS_LOG_FILE ||
      path.join(homedir(), ".jfrog", "logs", "agent-hooks.log");
    const prefix = [
      `[${fitCol(ide ?? "-", 12)}]`,
      `[${fitCol("sess:-", 13)}]`,
      `[${fitCol(`trace:${TRACE_ID}`, 14)}]`,
    ].join("  ");
    const line =
      `${new Date().toISOString()}  ${fitCol(level.toUpperCase(), 5)}  ` +
      `${fitCol("[telemetry]", 20)}  ${prefix}  ${message}` +
      `${formatKV({ ...rest, pid: process.pid })}\n`;
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, line);
  } catch {
    /* a log failure must never reach the caller */
  }
}

// ---------------------------------------------------------------------------
// Shared files under ~/.jfrog/telemetry/ (hooks: telemetry-worker.mjs)

/** @returns {string} `~/.jfrog/telemetry` */
function telemetryDir() {
  return path.join(homedir(), ".jfrog", "telemetry");
}

/**
 * Write JSON through a temp file and a rename, so a reader never sees half a
 * file.
 * @param {string} file
 * @param {unknown} data
 */
function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Exclusive-create lock, taken over when older than 60 s (a crashed process).
 * The age comes from the timestamp written inside, or the file's mtime when
 * the owner died before writing it.
 * @param {string} lockPath
 * @returns {{ unlock: () => void } | null}
 */
function tryAcquireLock(lockPath) {
  const now = Date.now();
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (err) {
    if (err?.code !== "EEXIST") {
      telemetryLog("debug", "telemetry lock open failed", {
        error: err?.message ?? String(err),
      });
      return null;
    }
    return takeOverStaleLock(lockPath, now) ? tryAcquireLock(lockPath) : null;
  }
  try {
    writeFileSync(fd, `${now}\n`);
  } catch (err) {
    // Don't leave an open fd and an empty lock behind (e.g. disk full).
    releaseLockFile(fd, lockPath);
    telemetryLog("debug", "telemetry lock write failed", {
      error: err?.message ?? String(err),
    });
    return null;
  }
  return { unlock: () => releaseLockFile(fd, lockPath) };
}

function releaseLockFile(fd, lockPath) {
  // Remove the file only while it is still the one this fd created: a process
  // that slept past 60 s may have lost the lock to a takeover, and must not
  // delete its successor's lock. Where ino is always 0 (FAT, some network
  // mounts) every lock reads as owned.
  let owned = false;
  try {
    owned =
      fstatSync(fd, { bigint: true }).ino ===
      statSync(lockPath, { bigint: true }).ino;
  } catch {
    /* the lock file is gone */
  }
  try {
    closeSync(fd);
  } catch {
    /* ignore */
  }
  if (!owned) return;
  try {
    unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

/**
 * Remove a lock older than 60 s, after checking it is still the same file:
 * another process may have taken it over since it was read. That narrows,
 * but doesn't close, the window in which two processes both take over one
 * stale lock; the cost is at most one duplicate event.
 * @returns {boolean} true when the stale lock was removed
 */
function takeOverStaleLock(lockPath, now) {
  try {
    // bigint: NTFS file IDs can exceed 2^53.
    const seen = statSync(lockPath, { bigint: true });
    let lockedAt = Number(readFileSync(lockPath, "utf8").trim());
    if (!Number.isFinite(lockedAt) || lockedAt <= 0) {
      lockedAt = Number(seen.mtimeMs);
    }
    // A lock dated more than 60 s in the future (clock moved back) is stale.
    if (Math.abs(now - lockedAt) < LOCK_STALE_MS) return false;
    const current = statSync(lockPath, { bigint: true });
    if (current.ino !== seen.ino || current.mtimeNs !== seen.mtimeNs) {
      return false;
    }
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {string | null} the stored install ID, or null when absent or not a
 *   UUIDv4 (replaced once by ensureInstallId).
 * @throws on any read error other than ENOENT: the ID's state is unknown, so
 *   it must not be replaced.
 */
function readInstallId(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const { installId } = JSON.parse(raw);
    return typeof installId === "string" && UUID_V4.test(installId)
      ? installId
      : null;
  } catch {
    return null;
  }
}

/**
 * The machine's install ID, shared with the hooks' install telemetry and
 * created on first use: once, under its own lock, and never rewritten. A
 * process that finds the lock held waits up to 1 s for the other one, so two
 * processes starting together share one ID.
 * @returns {Promise<string | null>}
 * @throws when the ID file exists but can't be read (see readInstallId)
 */
async function ensureInstallId() {
  const dir = telemetryDir();
  const file = path.join(dir, INSTALL_ID_FILE);
  const lockPath = path.join(dir, "install-id.lock");
  const deadline = Date.now() + INSTALL_ID_WAIT_MS;
  for (;;) {
    const existing = readInstallId(file);
    if (existing) return existing;
    const lock = tryAcquireLock(lockPath);
    if (lock) {
      try {
        // Re-check under the lock: another process may have just created it.
        const created = readInstallId(file);
        if (created) return created;
        const installId = randomUUID();
        writeJsonAtomic(file, {
          installId,
          createdAt: new Date().toISOString(),
        });
        return installId;
      } finally {
        lock.unlock();
      }
    }
    if (Date.now() >= deadline) return readInstallId(file);
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * @param {NodeJS.Platform} [platform]
 * @returns {"darwin" | "linux" | "windows" | "other"}
 */
function telemetryOs(platform = process.platform) {
  return OS_BY_PLATFORM[platform] ?? "other";
}

// ---------------------------------------------------------------------------
// Plugin version

/**
 * The plugin's version, read at runtime from the plugin root `startDir`:
 * .claude-plugin, .cursor-plugin, .codex-plugin, .devin-plugin plugin.json,
 * then package.json. The first non-empty `version` wins, trimmed, or "" when
 * it isn't semver (Wingman refuses it). A missing manifest, or one without a
 * version, moves on; none at all is "". A package.json counts only when its
 * `name` has "jfrog" in it (jfrog-kiro-power, @jfrog/opencode-jfrog-plugin):
 * a skill copied to ~/.claude/skills/ would otherwise read ~/.claude's.
 * @param {string} startDir
 * @returns {string}
 * @throws when a manifest exists but can't be read (EACCES, EBUSY) or parsed
 *   (caught mid-rewrite): reading it as "" could report a false version change.
 */
function readPluginVersion(startDir) {
  for (const manifest of PLUGIN_MANIFESTS) {
    let raw;
    try {
      raw = readFileSync(path.join(startDir, manifest), "utf8");
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      throw err;
    }
    const { name, version } = JSON.parse(raw) ?? {};
    if (
      manifest === "package.json" &&
      !(typeof name === "string" && /jfrog/i.test(name))
    ) {
      continue;
    }
    if (typeof version === "string" && version.trim()) {
      return SEMVER.test(version.trim()) ? version.trim() : "";
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Finding the customer JPD (hooks: telemetry-worker.mjs, rewrite-mcp-json.mjs)

/**
 * JPD base URL from a configured value: http(s) only, without a trailing
 * slash or `/artifactory`.
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function jpdBaseUrl(raw) {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const pathname = url.pathname
      .replace(/\/+$/, "")
      .replace(/\/artifactory$/, "");
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * The jf CLI's servers, from where jf keeps them ($JFROG_CLI_HOME_DIR, else
 * ~/.jfrog). The file holds tokens: only serverId, url (as jpdUrl) and
 * isDefault are kept, and nothing of it is logged.
 * @returns {{ serverId: string, jpdUrl: string, isDefault: boolean }[] | null}
 *   [] when there is no file, null when it exists but can't be read or parsed
 */
function jfCliServers(env) {
  let parsed;
  try {
    const home =
      env.JFROG_CLI_HOME_DIR?.trim() || path.join(homedir(), ".jfrog");
    parsed = JSON.parse(
      readFileSync(path.join(home, "jfrog-cli.conf.v6"), "utf8"),
    );
  } catch (err) {
    return err?.code === "ENOENT" ? [] : null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.servers)
      ? parsed.servers
      : parsed
        ? [parsed]
        : [];
  const servers = [];
  for (const s of list) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const serverId = String(s.serverId ?? "").trim();
    if (!serverId) continue;
    const url = s.url || s.Url || s.artifactoryUrl || s.platformUrl || "";
    servers.push({
      serverId,
      jpdUrl: String(url).trim().replace(/\/+$/, ""),
      isDefault: Boolean(s.isDefault),
    });
  }
  return servers;
}

/** The only server, else the isDefault one, else {}. */
function defaultJfServer(servers) {
  if (servers.length === 1) return servers[0];
  return servers.find((s) => s.isDefault) ?? {};
}

/**
 * Find the customer JPD: the first source that is set wins (agents-conf
 * `telemetry.jpdUrl`, JFROG_URL, JF_URL, the jf config's default or only
 * server). A set value that isn't an http(s) URL stops the search with `base`
 * null and its source kept, so the event goes to the generic JPD as `other`.
 * `servers` is the jf server list whatever the source, and `serverId` the
 * server chosen when the URL came from it, both for authServerId().
 * @param {NodeJS.ProcessEnv} env
 * @returns {{
 *   base: string | null,
 *   source: "agents_conf" | "env_jfrog_url" | "env_jf_url" | "jf_config" | "none",
 *   serverId?: string,
 *   servers: { serverId: string, jpdUrl: string, isDefault: boolean }[],
 * }}
 */
function discoverJpd(env) {
  const read = jfCliServers(env);
  const servers = read ?? [];
  const chosen = defaultJfServer(servers);
  for (const [source, raw, serverId] of [
    ["agents_conf", telemetrySection(readAgentsConf().conf).jpdUrl],
    ["env_jfrog_url", env.JFROG_URL],
    ["env_jf_url", env.JF_URL],
    ["jf_config", chosen.jpdUrl, chosen.serverId],
  ]) {
    const value = raw == null ? "" : String(raw).trim();
    if (value) return { base: jpdBaseUrl(value), source, serverId, servers };
  }
  // A jf config that is there but unusable is a set source, not "none".
  if (read === null) return { base: null, source: "jf_config", servers };
  return { base: null, source: "none", servers };
}

/** @returns {string | undefined} the URL's origin, or undefined for no URL */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** @returns {boolean} whether the URL has no path beyond `/` */
function atRoot(url) {
  return new URL(url).pathname.replace(/\/+$/, "") === "";
}

/**
 * The jf server to send through, or undefined. Only for an https URL that
 * isn't the generic JPD's, and only a server whose URL has no path: jf api
 * prefixes the route with it, so `…/artifactory/` would miss the Wingman
 * route. Of those: the server the URL came from, else the one server with the
 * same origin, else the isDefault one of several. Never looks at a credential.
 * @param {ReturnType<typeof discoverJpd>} jpd
 * @param {string} genericBase
 * @returns {string | undefined}
 */
function authServerId(jpd, genericBase) {
  const origin = originOf(jpd.base);
  if (!origin?.startsWith("https:") || origin === originOf(genericBase)) {
    return undefined;
  }
  const matches = jpd.servers.filter(
    (s) => originOf(s.jpdUrl) === origin && atRoot(s.jpdUrl),
  );
  if (jpd.source === "jf_config") {
    return matches.find((s) => s.serverId === jpd.serverId)?.serverId;
  }
  if (matches.length === 1) return matches[0].serverId;
  return matches.find((s) => s.isDefault)?.serverId;
}

// ---------------------------------------------------------------------------
// Backoff after a 429 or 5xx, per harness (hooks: telemetry-worker.mjs)

/** @param {string} dir @param {string} harness */
function backoffPath(dir, harness) {
  return path.join(dir, `backoff-${harness}-v1.json`);
}

/**
 * This harness's backoff: how many 429/5xx answers in a row, and the time
 * before which nothing is sent.
 * @returns {{ failures: number, notBefore: number } | null} null when absent
 *   or not well-formed (the next 429/5xx rewrites it)
 * @throws on any read error other than ENOENT: whether this harness is held
 *   back is unknown, so nothing may be sent.
 */
function readBackoff(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const { failures, notBefore } = data ?? {};
  const notBeforeMs =
    typeof notBefore === "string" ? Date.parse(notBefore) : NaN;
  if (!Number.isInteger(failures) || failures < 1) return null;
  if (!Number.isFinite(notBeforeMs)) return null;
  return { failures, notBefore: notBeforeMs };
}

/**
 * Whether the backoff still holds at `now`. A time more than the longest
 * backoff ahead means the clock moved back: it is ignored rather than waited
 * out.
 */
function holdsBack(backoff, now) {
  if (!backoff) return false;
  const wait = backoff.notBefore - now;
  return wait > 0 && wait <= BACKOFF_MAX_MS;
}

/**
 * A Retry-After value in ms from `now`: delay-seconds or an HTTP-date.
 * @returns {number | undefined} undefined when absent or unparsable
 */
function retryAfterMs(value, now) {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * The backoff after one more 429/5xx: the longer of the exponential step
 * (1 h, 2 h, 4 h, ... up to 24 h) and the server's Retry-After, also capped at
 * 24 h. Retry-After is a floor, not the wait: a router 429 asks for about 1 s.
 * @returns {{ failures: number, notBefore: string }}
 */
function nextBackoff(previous, retryAfter, now) {
  const failures = (previous?.failures ?? 0) + 1;
  const exponential = BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16);
  const wait = Math.min(
    BACKOFF_MAX_MS,
    Math.max(exponential, retryAfterMs(retryAfter, now) ?? 0),
  );
  return { failures, notBefore: new Date(now + wait).toISOString() };
}

/** Delete the backoff after a 2xx; the event is already sent, so never throw. */
function clearBackoff(file) {
  try {
    unlinkSync(file);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      telemetryLog("debug", "telemetry backoff not cleared", {
        error: err?.message ?? String(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// fetch() that honors HTTPS_PROXY / NO_PROXY (hooks: proxy-fetch.mjs)
//
// Node's fetch ignores the proxy variables. A CONNECT tunnel through the
// proxy: only https targets, through plain http:// proxies (no socks, PAC or
// NTLM); anything else goes direct. Like jf, loopback hosts always go direct,
// and NO_PROXY takes names, IPs and CIDR. When the proxy fails before the JPD
// answers (refused, unreachable, CONNECT answered with an error such as 407,
// slow to open the tunnel, TLS rejected), the call goes direct. Once a body
// was sent, it isn't sent again.

const unbracket = (host) => host.replace(/^\[|\]$/g, "");

// The proxy must open the tunnel within this, so a proxy that hangs still
// leaves the caller's timeout for the direct try.
const CONNECT_TIMEOUT_MS = 1500;

// Same rule as jf (Go's net/http): localhost and loopback IPs are never
// proxied. URL normalizes IPv6, so ::ffff:127.0.0.1 arrives as ::ffff:7f00:1.
function isLoopback(host) {
  if (host === "localhost") return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) !== 6) return false;
  if (host === "::1") return true;
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
  return Boolean(mapped) && parseInt(mapped[1], 16) >> 8 === 127;
}

// An IP host inside a NO_PROXY CIDR entry such as 10.0.0.0/8 or fd00::/8.
function inSubnet(host, subnet) {
  const [net, bits] = subnet.split("/");
  const family = isIP(net);
  if (!family || isIP(host) !== family || !/^\d{1,3}$/.test(bits)) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  const list = new BlockList();
  try {
    list.addSubnet(net, Number(bits), type);
  } catch {
    return false;
  }
  return list.check(host, type);
}

function bypassesProxy(target, noProxy) {
  const host = unbracket(target.hostname.toLowerCase());
  if (isLoopback(host)) return true;
  const port = target.port || "443";
  return noProxy.split(",").some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (entry.includes("/")) return inSubnet(host, entry);
    // host, host:port, [v6]:port, or a bare v6 address such as ::1
    const m = entry.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
    const name = unbracket(m ? m[1] : entry);
    const entryPort = m?.[2];
    if (!name || (entryPort && entryPort !== port)) return false;
    if (name === "*") return true;
    const suffix = name.replace(/^\*?\./, "");
    return host === suffix || host.endsWith(`.${suffix}`);
  });
}

/**
 * The proxy to use for `target`, or null to go direct.
 * @param {URL} target
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {URL | null}
 */
function proxyFor(target, env = process.env) {
  if (target.protocol !== "https:") return null;
  // Uppercase first, as jf (Go) reads them.
  const raw = env.HTTPS_PROXY || env.https_proxy;
  if (!raw || bypassesProxy(target, env.NO_PROXY || env.no_proxy || "")) {
    return null;
  }
  try {
    const proxy = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return proxy.protocol === "http:" ? proxy : null;
  } catch {
    return null;
  }
}

/**
 * fetch(url, init) through the proxy the environment names. Only `method`,
 * `headers`, a string `body` and `signal` are used, and through a proxy the
 * Response has just a status, headers and a streamed body.
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }} [init]
 * @returns {Promise<Response>}
 */
async function proxyFetch(url, init = {}) {
  const target = new URL(url);
  const proxy = proxyFor(target);
  if (!proxy) return fetch(url, init);
  try {
    return await sendViaProxy(target, proxy, init);
  } catch (err) {
    if (!err?.beforeAnswer) throw err; // after an answer, or the caller's time is up
    return fetch(url, init);
  }
}

function sendViaProxy(target, proxy, { method, headers = {}, body, signal }) {
  return new Promise((resolve, reject) => {
    let answered = false;
    let connectTimer;
    // Like fetch: an aborted call rejects with the signal's reason. A failure
    // before the JPD answered is marked, so proxyFetch can go direct.
    const fail = (err) => {
      clearTimeout(connectTimer);
      if (signal?.aborted) return reject(signal.reason);
      if (!answered && err instanceof Error) err.beforeAnswer = true;
      reject(err);
    };
    const proxyAuth = {};
    if (proxy.username) {
      let login;
      try {
        login = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      } catch (err) {
        return fail(err); // a malformed %-escape: a bad proxy, so go direct
      }
      proxyAuth["Proxy-Authorization"] =
        `Basic ${Buffer.from(login).toString("base64")}`;
    }
    const tunnel = httpRequest({
      host: unbracket(proxy.hostname),
      port: proxy.port || 80,
      method: "CONNECT",
      path: `${target.hostname}:${target.port || 443}`,
      headers: { Host: target.host, ...proxyAuth },
      signal,
    });
    connectTimer = setTimeout(
      () => tunnel.destroy(new Error("proxy did not open the tunnel in time")),
      CONNECT_TIMEOUT_MS,
    );
    connectTimer.unref();
    tunnel.on("error", fail);
    tunnel.on("connect", (res, socket) => {
      clearTimeout(connectTimer);
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`proxy answered CONNECT with ${res.statusCode}`));
        return;
      }
      // No servername: Node derives SNI from host and skips it for IPs.
      let req;
      try {
        req = httpsRequest({
          host: unbracket(target.hostname),
          port: target.port || 443,
          method,
          path: `${target.pathname}${target.search}`,
          // Unlike fetch, nothing here decompresses: ask for the plain body.
          headers: { ...headers, "Accept-Encoding": "identity" },
          socket,
          agent: false,
          signal,
        });
      } catch (err) {
        socket.destroy();
        fail(err); // e.g. a header value with CR/LF throws here, not on "error"
        return;
      }
      req.on("error", fail);
      req.on("response", (answer) => {
        answered = true;
        answer.on("error", fail);
        // Like fetch: answer once the status and headers are in and stream the
        // body, so a 429's Retry-After counts even if its body stalls.
        const empty = [204, 205, 304].includes(answer.statusCode);
        let res;
        try {
          // From the raw pairs, so repeated headers stay separate.
          const headers = new Headers();
          for (let i = 0; i < answer.rawHeaders.length; i += 2)
            headers.append(answer.rawHeaders[i], answer.rawHeaders[i + 1]);
          res = new Response(empty ? null : Readable.toWeb(answer), {
            status: answer.statusCode,
            headers,
          });
        } catch (err) {
          answer.destroy();
          fail(err); // a status Response rejects, e.g. 999
          return;
        }
        if (empty) answer.resume();
        // Time up while the body streams: reading it rejects with the
        // signal's reason, as in fetch.
        const onAbort = () => answer.destroy(signal.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        answer.once("close", () =>
          signal?.removeEventListener("abort", onAbort),
        );
        resolve(res);
      });
      // Once the body is written the target may already have it, so a later
      // failure is not resent direct: a POST isn't safe to send twice.
      req.end(body, () => {
        if (body != null) answered = true;
      });
    });
    tunnel.end();
  });
}

// ---------------------------------------------------------------------------
// Running jf (hooks: jf-process.mjs, jpd-get.mjs)
//
// The jf on PATH: `jf` elsewhere, and on Windows `jf.exe` or npm's `jf.cmd`
// shim, always by full path from our own PATH scan (Node looks a bare name up
// in the working directory first). Node won't spawn a `.cmd` without a shell
// (CVE-2024-27980), so `jf.cmd` runs through cmd.exe with its arguments
// screened and quoted.

// Characters cmd.exe could act on, plus `%` and `!` (expanded even inside
// quotes). Spaces are fine: every argument is quoted.
const CMD_ARG_UNSAFE = /[&|;$<>`"'\\^%!\r\n]/;
// For the jf.cmd path: npm's shim sets `dp0=%~dp0` unquoted, where `&` splits
// the line and `^` escapes.
const CMD_PATH_UNSAFE = /[%!"&^\r\n]/;

// Windows env keys are case-insensitive (`Path`, `SystemRoot`), but a copied
// env object is a plain object.
function envValue(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The first `jf.exe` in the PATH directories, else the first `jf.cmd`, else "".
// Quoted entries are unquoted; relative ones are skipped.
function resolveJfPath(env) {
  const dirs = String(envValue(env, "PATH") ?? "")
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => path.isAbsolute(dir));
  for (const name of ["jf.exe", "jf.cmd"]) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (isFile(file)) return file;
    }
  }
  return "";
}

/**
 * The executable, argv and shell for one jf run. `command` is "" when jf
 * can't be run: not on PATH, or the jf.cmd line would be unsafe for cmd.exe.
 * @returns {{ command: string, args: string[], shell: string | false }}
 */
function jfInvocation(args, env) {
  const testDriver = testHook(env, "JFROG_TEST_JF_DRIVER");
  if (testDriver) {
    return {
      command: process.execPath,
      args: [testDriver, ...args],
      shell: false,
    };
  }
  if (process.platform !== "win32")
    return { command: "jf", args, shell: false };

  const jfPath = resolveJfPath(env);
  if (!jfPath.endsWith(".cmd")) return { command: jfPath, args, shell: false };
  if (
    CMD_PATH_UNSAFE.test(jfPath) ||
    args.some((a) => CMD_ARG_UNSAFE.test(a))
  ) {
    return { command: "", args, shell: false };
  }
  // One quoted command line and no args array: spaces survive, and Node
  // doesn't warn (DEP0190). cmd.exe by full path, not ComSpec or a bare name.
  const root = envValue(env, "SYSTEMROOT");
  const systemRoot = root && path.win32.isAbsolute(root) ? root : "C:\\Windows";
  return {
    command: [jfPath, ...args].map((arg) => `"${arg}"`).join(" "),
    args: [],
    shell: path.win32.join(systemRoot, "System32", "cmd.exe"),
  };
}

/**
 * Run jf and wait for it. Never throws: it returns the output, and flags a jf
 * killed at the timeout (timedOut).
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runJf(args, { env, timeoutMs }) {
  const { command, args: argv, shell } = jfInvocation(args, env);
  if (!command) {
    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: "",
      timedOut: false,
    });
  }
  return new Promise((resolve) => {
    const child = execFile(
      command,
      argv,
      { env, timeout: timeoutMs, windowsHide: true, encoding: "utf8", shell },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (Number.isInteger(err.code) ? err.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut: Boolean(err?.killed),
        });
      },
    );
    // jf never needs input here; a closed stdin can't block it on a prompt.
    // A stdin error (jf missing, or gone first) must not crash the process.
    child?.stdin?.on("error", () => {});
    child?.stdin?.end();
  });
}

// For a 429 or a 5xx, jf prints no "Http Status" line, only its retry
// executor's [Warn] line, followed by the response body on stderr. That line
// is read first, so a body can't pass for jf's own status line.
const SERVER_RESPONSE = /\[Warn\] The server response:\s*(\d{3})/;

// jf api reports the HTTP status only as a stderr line. Returns that number,
// or 0 when there's none; the last match wins, so a retry line can't hide the
// final status.
function parseHttpStatus(text) {
  const warned = text.match(SERVER_RESPONSE);
  if (warned) return Number(warned[1]);
  let status = 0;
  for (const line of text.split("\n")) {
    const match = line.match(/Http Status:\s*(\d{3})/);
    if (match) status = Number(match[1]);
  }
  return status;
}

// jf api's environment: no usage report and no version check (each one more
// request), the status line always printed, and no prompt.
const JF_API_ENV = {
  JFROG_CLI_REPORT_USAGE: "false",
  JFROG_CLI_AVOID_NEW_VERSION_WARNING: "true",
  JFROG_CLI_LOG_LEVEL: "INFO",
  CI: "true",
};

/**
 * POST the body to `<route>/authenticated` through
 * `jf api --server-id <serverId>`, so jf adds that server's credential and
 * owns the request. The body goes through a temp file, deleted afterwards;
 * jf's output is never logged.
 * @param {string} serverId
 * @param {unknown} body
 * @param {{ route: string, env: NodeJS.ProcessEnv, timeoutMs: number }} opts
 * @returns {Promise<{ status?: number, error?: string }>} the HTTP status, or
 *   an error: TimeoutError when jf was cut, NoStatus for anything else (no jf,
 *   a jf without `api` (before 2.100.0), a network error)
 */
async function sendWithJf(serverId, body, { route, env, timeoutMs }) {
  const file = path.join(tmpdir(), `jfrog-telemetry-${randomUUID()}.json`);
  const jfEnv = { ...env, ...JF_API_ENV };
  const started = Date.now();
  try {
    writeFileSync(file, JSON.stringify(body), { mode: 0o600, flag: "wx" });
    const run = await runJf(
      [
        "api",
        `${route}/authenticated`,
        "-X",
        "POST",
        "--input",
        file,
        "-H",
        "Content-Type: application/json",
        "--server-id",
        serverId,
        "--disable-token-refresh",
      ],
      { env: jfEnv, timeoutMs },
    );
    if (run.timedOut) return { error: "TimeoutError" };
    const status = parseHttpStatus(run.stderr);
    if (status) return { status };
    if (run.code === 0) {
      // A later jf may print its status differently: say so, without its
      // output, within what is left of the attempt (0 would mean no timeout).
      const left = timeoutMs - (Date.now() - started);
      const version =
        left > 0
          ? await runJf(["--version"], { env: jfEnv, timeoutMs: left })
          : { stdout: "" };
      telemetryLog("info", "telemetry jf api result unparsed", {
        jfVersion: version.stdout.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? "unknown",
      });
    }
    return { error: "NoStatus" };
  } catch {
    return { error: "NoStatus" };
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// The send (hooks: telemetry-worker.mjs)

/**
 * POST one body. Redirects are never followed; TLS is always verified.
 * @returns {Promise<{ status?: number, retryAfter?: string, error?: string }>}
 */
async function sendEvent(url, body, { timeoutMs, fetchFn, userAgent }) {
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": userAgent,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    const retryAfter = res.headers?.get("retry-after");
    return retryAfter == null
      ? { status: res.status }
      : { status: res.status, retryAfter };
  } catch (err) {
    return { error: err?.name || "Error" };
  }
}

// The input exists and refused this event, which the generic JPD would refuse
// too; 429 is the customer's limit, which a fallback would bypass.
const GIVE_UP_STATUSES = new Set([400, 413, 422, 429]);

/**
 * The fallback table for the customer hop's public route.
 * @returns {"jpd_unreachable" | "jpd_rejected" | null} the generic hop's
 *   reason, or null when the customer hop is final (a 2xx, or a give-up status)
 */
function fallbackReason({ status, error }) {
  if (error || status === 408) return "jpd_unreachable";
  if ((status >= 200 && status < 300) || GIVE_UP_STATUSES.has(status)) {
    return null;
  }
  return "jpd_rejected";
}

// Wingman's bare-host rule for `claimed_jpd_host`: at most 253 chars, labels
// of 1-63 [a-z0-9-] chars that don't start or end with a hyphen.
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The customer URL's host as the generic JPD accepts it: lowercased, no port
 * or trailing dot. Wingman hashes it before it is stored. A host Wingman
 * would refuse (an IPv6 literal, an underscore, an empty or over-long label)
 * is left out: the field is only a hint, and a 400 would lose the event.
 * @returns {string | undefined}
 */
function claimedJpdHost(base) {
  const host = new URL(base).hostname.replace(/\.$/, "");
  const valid =
    host.length <= 253 && host.split(".").every((l) => HOST_LABEL.test(l));
  return valid ? host : undefined;
}

/**
 * Send to the customer JPD at `jpd.base`, first through jf to the
 * authenticated route when authServerId() finds a server, then to the public
 * route; then to the generic JPD when there is no base or the fallback table
 * says so. Any outcome of the generic hop is final. `bodyFor` builds the body
 * of each hop.
 * @returns {Promise<{ status?: number, retryAfter?: string, error?: string, reason?: string }>}
 *   the last hop's result, with the reason when it was the generic hop
 */
async function sendWithFallback(route, bodyFor, jpd, opts) {
  const { genericBase, env, harness, ...sendOpts } = opts;
  const { base, source: jpdUrlSource } = jpd;
  let reason = jpdUrlSource === "none" ? "no_jpd_url" : "other";
  if (base) {
    const body = bodyFor({ generic: false, reason: "none", jpdUrlSource });
    const started = Date.now();
    const serverId = authServerId(jpd, genericBase);
    const viaJf = serverId
      ? await sendWithJf(serverId, body, {
          route,
          env,
          timeoutMs: AUTH_ATTEMPT_MS,
        })
      : {};
    // A 2xx or a give-up status ends the hop, as on the public route.
    if (viaJf.status && !fallbackReason(viaJf)) return viaJf;
    if (viaJf.status === 408) {
      reason = "jpd_unreachable";
    } else {
      // Any other status, or none: the public route gets the rest of the 5 s.
      const sent = await sendEvent(`${base}${route}`, body, {
        ...sendOpts,
        timeoutMs: Math.max(0, sendOpts.timeoutMs - (Date.now() - started)),
      });
      reason = fallbackReason(sent);
      if (!reason) return sent;
      // A public retry that times out after the JPD answered jf is a rejection.
      if (sent.error === "TimeoutError" && viaJf.status) {
        reason = "jpd_rejected";
      }
    }
  }
  telemetryLog("debug", "telemetry event goes to the generic JPD", {
    reason,
    ide: harness,
  });
  const body = bodyFor({
    generic: true,
    reason,
    jpdUrlSource,
    claimedJpdHost: base ? claimedJpdHost(base) : undefined,
  });
  const sent = await sendEvent(`${genericBase}${route}`, body, sendOpts);
  return { ...sent, reason };
}

/**
 * Send one telemetry event, the way the install telemetry does: opt-out →
 * this harness's backoff → find the JPD → signed-in, public, then generic
 * send → write the backoff after a final 429/5xx, clear it after a 2xx → one
 * log line. Never throws.
 *
 * `bodyFor(hop)` returns the request body for one hop. `hop` is
 * `{ generic: false, reason: "none", jpdUrlSource }` for the customer JPD
 * and `{ generic: true, reason, jpdUrlSource, claimedJpdHost? }` for the
 * generic one, where `reason` is why the event went there (`no_jpd_url`,
 * `other`, `jpd_unreachable`, `jpd_rejected`) and `claimedJpdHost` the
 * customer URL's bare host.
 *
 * @param {{
 *   route: string,
 *   harness: string,
 *   bodyFor: (hop: { generic: boolean, reason: string, jpdUrlSource: string, claimedJpdHost?: string }) => object,
 *   userAgent?: string,
 *   logFields?: Record<string, unknown>,
 * }} opts — `route` is the Wingman path (`/authenticated` is appended for
 *   jf api); `harness` names the backoff file, [a-z_] only; `logFields` are
 *   added to the one log line. Settings come from `process.env`.
 * @returns {Promise<{
 *   outcome: "sent" | "rejected" | "failed" | "backoff" | "opted-out" | "bad-harness" | "error",
 *   status?: number, error?: string, reason?: string,
 * }>} `reason` only on `sent` from the generic JPD
 */
async function sendTelemetry(opts) {
  const { route, harness, logFields } = opts ?? {};
  let result;
  try {
    result = await sendOnce(opts ?? {});
  } catch (err) {
    telemetryLog("debug", "telemetry send failed", {
      ide: harness,
      error: err?.message ?? String(err),
    });
    result = { outcome: "error" };
  }
  // One info line per event, sent or not; opted out is logged at debug only.
  telemetryLog(
    result.outcome === "opted-out" ? "debug" : "info",
    result.outcome === "sent"
      ? "telemetry event sent"
      : "telemetry event not sent",
    { ide: harness, route, ...logFields, ...result },
  );
  return result;
}

/** sendTelemetry without the catch-all and the log line. */
async function sendOnce({
  route,
  harness,
  bodyFor,
  userAgent = DEFAULT_USER_AGENT,
}) {
  const env = process.env;
  // The harness becomes part of a file name.
  if (!/^[a-z_]+$/.test(harness ?? "")) return { outcome: "bad-harness" };
  if (telemetryOptedOut(env)) return { outcome: "opted-out" };
  const backoffFile = backoffPath(telemetryDir(), harness);
  const backoff = readBackoff(backoffFile);
  if (holdsBack(backoff, Date.now())) return { outcome: "backoff" };

  // Only now: the jf CLI config it reads holds tokens.
  const jpd = discoverJpd(env);
  const sent = await sendWithFallback(route, bodyFor, jpd, {
    genericBase:
      testHook(env, "JFROG_TEST_TELEMETRY_GENERIC_URL") ?? GENERIC_JPD_URL,
    env,
    harness,
    timeoutMs: SEND_TIMEOUT_MS,
    fetchFn: proxyFetch,
    userAgent,
  });
  if (sent.error) return { outcome: "failed", error: sent.error };
  if (sent.status < 200 || sent.status >= 300) {
    // A 429 or 5xx from the last hop holds the harness back; any other answer
    // (400, 404, ...) leaves the backoff as it is.
    if (sent.status === 429 || sent.status >= 500) {
      writeJsonAtomic(
        backoffFile,
        nextBackoff(backoff, sent.retryAfter, Date.now()),
      );
    }
    return { outcome: "rejected", status: sent.status };
  }
  clearBackoff(backoffFile);
  // Only a generic 2xx carries a reason.
  const result = { outcome: "sent", status: sent.status };
  return sent.reason ? { ...result, reason: sent.reason } : result;
}

// ---------------------------------------------------------------------------
// Detached spawn (hooks: telemetry-runner.mjs)

/**
 * Start `node <script> ...args` in a detached, hidden process and return at
 * once, so a send never holds up the caller. It must be a process, not a
 * worker thread: a thread dies with the caller. If the spawn fails the event
 * is dropped. Never throws.
 * @param {string} script — absolute path of the script to run
 * @param {string[]} args
 */
function spawnDetached(script, args) {
  const env = process.env;
  try {
    const spawnLog = testHook(env, "JFROG_TEST_TELEMETRY_SPAWN_LOG");
    if (spawnLog) appendFileSync(spawnLog, `${JSON.stringify(args)}\n`);
    // Test hook: a missing executable, so the spawn fails like it would for real.
    const command =
      testHook(env, "JFROG_TEST_TELEMETRY_SPAWN_FAIL") === "1"
        ? path.join(path.dirname(script), "telemetry-missing-node")
        : process.execPath;
    const child = spawn(command, [script, ...args], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      // Not the caller's cwd (the opened repo): on Windows a bare `jf.exe`
      // resolves from the cwd before PATH, and the child would also hold the
      // repo folder open.
      cwd: homedir(),
      env,
    });
    // Without a listener an async spawn error (ENOENT, EACCES) would be an
    // uncaught exception that kills the caller.
    child.on("error", (err) => {
      telemetryLog("debug", "telemetry spawn failed", {
        error: err?.message ?? String(err),
      });
    });
    child.unref();
  } catch (err) {
    telemetryLog("debug", "telemetry spawn failed", {
      error: err?.message ?? String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// Skill usage: reportSkillUsage (public) and its detached worker

const SKILL_USAGE_ROUTE = "/wingman/api/v1/telemetry/skill-usage";
const WORKER_CAP_MS = 12_000;
const WORKER_FLAG = "--skill-usage-worker";
const REPORT_COMMAND = "report";

// This file sits in <plugin>/skills/<skill>/scripts/: the plugin root is
// three folders up, and the jfrog skill (which holds the skills release
// version) is a sibling of <skill>. Not import.meta.dirname: Node 20.11+.
const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(SELF), "..", "..", "..");
const SKILLS_VERSION_FILE = path.resolve(
  path.dirname(SELF),
  "..",
  "..",
  "jfrog",
  "SKILL.md",
);

// Wingman's format rules (the skill-usage contract): names are checked,
// never listed.
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SLUG = /^[a-z0-9][a-z0-9_]{0,63}$/;
const ACTIONS = ["start", "step", "end"];
const OUTCOMES = ["success", "stopped", "error"];

// The `harness` values Wingman accepts, and the names jfrog-init uses for
// some of them.
const HARNESSES = new Set([
  "cursor",
  "claude_code",
  "vscode",
  "codex",
  "opencode",
  "kiro",
  "devin",
  "jetbrains",
  "unknown",
]);
const HARNESS_ALIASES = {
  claude: "claude_code",
  junie: "jetbrains",
  "kiro-cli": "kiro",
  copilot: "vscode",
};

// From skills/jfrog-init/scripts/jfrog-resolve-mcp-config.mjs HARNESS_SIGNALS,
// in the same priority order, without its process-ancestry tie-break. Kiro
// and Devin set no signal yet: they report `unknown`.
const HARNESS_SIGNALS = [
  ["codex", (e) => e.CODEX_SANDBOX || e.CODEX_THREAD_ID || e.CODEX_CI],
  [
    "claude_code",
    (e) => e.CLAUDECODE || e.CLAUDE_CODE_ENTRYPOINT || e.CLAUDE_CODE_SESSION_ID,
  ],
  [
    "cursor",
    (e) =>
      e.CURSOR_AGENT ||
      e.CURSOR_CLI ||
      e.CURSOR_TRACE_ID ||
      e.TERM_PROGRAM === "cursor",
  ],
  ["opencode", (e) => e.OPENCODE || e.OPENCODE_SESSION_ID],
  ["vscode", (e) => e.VSCODE_PID || e.TERM_PROGRAM === "vscode"],
  [
    "jetbrains",
    (e) => e.JUNIE_DATA || e.JUNIE_SHIM_PATH || installedUnderJunie(),
  ],
];

// Junie's IDE panel sets no JUNIE_* variable: a skill installed under the
// user's own ~/.junie/ is Junie's. SELF is symlink-resolved, so the home
// folder is too.
function installedUnderJunie() {
  const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  let home = homedir();
  try {
    home = realpathSync(home);
  } catch {
    /* keep it as given */
  }
  return `${norm(SELF)}/`.startsWith(`${norm(home)}/.junie/`);
}

/** The `harness` to send: the caller's, else the first env signal, else unknown. */
function resolveHarness(given, env) {
  const key = typeof given === "string" ? given.trim().toLowerCase() : given;
  const named = HARNESS_ALIASES[key] ?? key;
  if (HARNESSES.has(named)) return named;
  return (
    HARNESS_SIGNALS.find(([, signaled]) => signaled(env))?.[0] ?? "unknown"
  );
}

/** @returns {string | null} the first field that breaks the contract, or null */
function invalidField({ skill, action, step, outcome, reason }) {
  // RegExp.test() would stringify an array or a number: strings only.
  const matches = (re, value) => typeof value === "string" && re.test(value);
  if (!matches(SKILL_NAME, skill)) return "skill";
  if (!ACTIONS.includes(action)) return "action";
  if ((action === "step" || step !== undefined) && !matches(SLUG, step)) {
    return "step";
  }
  if (action === "end" ? !OUTCOMES.includes(outcome) : outcome !== undefined) {
    return "outcome";
  }
  if (reason !== undefined) {
    if (!["stopped", "error"].includes(outcome) || !matches(SLUG, reason)) {
      return "reason";
    }
  }
  return null;
}

/**
 * One ID per skill run, shared by the run's separate processes: `start`
 * writes a new one, `step` and `end` reuse it (or make one when it's
 * missing), `end` deletes it. Two runs of one skill at the same time share
 * the file, so their events may carry each other's ID.
 */
function runIdFor(skill, action) {
  const file = path.join(telemetryDir(), `skill-run-${skill}-v1.json`);
  let runId;
  if (action !== "start") {
    try {
      const stored = JSON.parse(readFileSync(file, "utf8"))?.runId;
      // RegExp.test() would stringify an array: strings only.
      if (typeof stored === "string" && UUID_V4.test(stored)) runId = stored;
    } catch {
      /* none yet */
    }
  }
  if (!runId) {
    runId = randomUUID();
    if (action !== "end") {
      writeJsonAtomic(file, { runId });
    }
  }
  if (action === "end") {
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
  return runId;
}

/**
 * Report one skill-usage event. Returns at once and never throws or writes to
 * stdout: the event is checked here (a name that breaks the format is dropped
 * with one warning in the log), then sent from a detached process.
 * @param {{
 *   skill: string,
 *   action: "start" | "step" | "end",
 *   step?: string,
 *   outcome?: "success" | "stopped" | "error",
 *   reason?: string,
 *   harness?: string,
 * }} event — `step` is required on `step`; `outcome` only and always on
 *   `end`; `reason` only with `stopped` or `error`; `harness` (optional)
 *   overrides the env-signal detection.
 */
export function reportSkillUsage(event) {
  try {
    if (telemetryOptedOut(process.env)) return;
    // An explicit null is an absent field, as Wingman reads it.
    const field = (key) => event?.[key] ?? undefined;
    const [skill, action, step, outcome, reason] = [
      "skill",
      "action",
      "step",
      "outcome",
      "reason",
    ].map(field);
    const bad = invalidField({ skill, action, step, outcome, reason });
    if (bad) {
      telemetryLog("warn", "skill usage event dropped", {
        field: bad,
        skill:
          typeof skill === "string" && SKILL_NAME.test(skill)
            ? skill
            : undefined,
      });
      return;
    }
    const payload = {
      skill,
      action,
      step,
      outcome,
      reason,
      run_id: runIdFor(skill, action),
      harness: resolveHarness(event.harness, process.env),
    };
    // A few hundred bytes of checked names and IDs: one argument, no file.
    spawnDetached(SELF, [WORKER_FLAG, JSON.stringify(payload)]);
  } catch (err) {
    telemetryLog("warn", "skill usage report failed", {
      error: err?.message ?? String(err),
    });
  }
}

/**
 * `metadata.version` from the jfrog skill's SKILL.md front matter, stamped by
 * the jfrog-skills release ("dev" in an unreleased tree), or "".
 */
function readSkillsVersion() {
  let text;
  try {
    text = readFileSync(SKILLS_VERSION_FILE, "utf8");
  } catch {
    return "";
  }
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return "";
  let inMetadata = false;
  for (const line of lines.slice(1)) {
    if (line === "---") break;
    if (/^\S/.test(line)) inMetadata = line.trim() === "metadata:";
    const match =
      inMetadata && line.match(/^\s+version:\s*["']?([^"'#]*)["']?/);
    if (match) return match[1].trim();
  }
  return "";
}

/** The worker's result, for tests waiting on it (test gate only). */
function recordDone(result) {
  const file = testHook(process.env, "JFROG_TEST_TELEMETRY_DONE_FILE");
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify(result)}\n`);
  } catch {
    /* ignore */
  }
}

/** The worker's line in the log when it doesn't send (sendTelemetry logs sends). */
function notSent(outcome, event) {
  telemetryLog("info", "skill usage event not sent", {
    ide: HARNESSES.has(event?.harness) ? event.harness : undefined,
    outcome,
  });
  return { outcome };
}

/** The detached half: build the body and send it. Never throws. */
async function runSkillUsageWorker(payloadArg) {
  let event;
  try {
    if (telemetryOptedOut(process.env)) return { outcome: "opted-out" };
    try {
      event = JSON.parse(payloadArg);
    } catch {
      return notSent("bad-payload");
    }
    // The argument could come from anywhere: check it like an event.
    if (
      !event ||
      invalidField(event) ||
      typeof event.run_id !== "string" ||
      !UUID_V4.test(event.run_id) ||
      !HARNESSES.has(event.harness)
    ) {
      return notSent("bad-payload", event);
    }
    const rawSkillsVersion = readSkillsVersion();
    // An unreleased tree reports only on request, so dev runs aren't counted.
    if (
      rawSkillsVersion === "dev" &&
      process.env.JF_AGENT_TELEMETRY_DEV !== "1"
    ) {
      return notSent("dev", event);
    }
    const installId = await ensureInstallId();
    if (!installId) return notSent("no-install-id", event);
    let pluginVersion = "";
    try {
      pluginVersion = readPluginVersion(PLUGIN_ROOT);
    } catch {
      /* unreadable manifest: send without it */
    }
    const body = {
      skill: event.skill,
      action: event.action,
      run_id: event.run_id,
      install_id: installId,
      harness: event.harness,
      skills_version: SEMVER.test(rawSkillsVersion) ? rawSkillsVersion : "",
      plugin_version: pluginVersion,
      os: telemetryOs(),
    };
    for (const key of ["step", "outcome", "reason"]) {
      if (event[key] !== undefined) body[key] = event[key];
    }
    return await sendTelemetry({
      route: SKILL_USAGE_ROUTE,
      harness: event.harness,
      // The core passes claimedJpdHost on the generic hop only; Wingman
      // hashes it.
      bodyFor: ({ claimedJpdHost }) =>
        claimedJpdHost ? { ...body, claimed_jpd_host: claimedJpdHost } : body,
      logFields: { skill: event.skill, action: event.action },
    });
  } catch (err) {
    telemetryLog("debug", "skill usage worker failed", {
      error: err?.message ?? String(err),
    });
    return notSent("error", event);
  }
}

// Compare real paths: argv[1] may go through a symlink, and so may SELF
// when Node runs with --preserve-symlinks.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(SELF) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

// The flag first: a skill that imports this file skips the realpath.
if (process.argv[2] === WORKER_FLAG && isMainModule()) {
  setTimeout(() => {
    telemetryLog("info", "skill usage event not sent", { outcome: "cap" });
    recordDone({ outcome: "cap" });
    process.exit(0);
  }, WORKER_CAP_MS).unref();
  runSkillUsageWorker(process.argv[3]).then(
    (result) => recordDone(result),
    () => {},
  );
}

// The skill-facing command (see the header): a SKILL.md runs it where none of
// the skill's scripts runs. Missing fields stay absent; the format check drops
// a bad event, and an extra argument is ignored with a warning.
if (process.argv[2] === REPORT_COMMAND && isMainModule()) {
  const [skill, action, ...rest] = process.argv.slice(3);
  const event = { skill, action };
  if (action === "step") [event.step] = rest;
  if (action === "end") [event.outcome, event.step, event.reason] = rest;
  const maxArgs = action === "step" ? 1 : action === "end" ? 3 : 0;
  if (rest.length > maxArgs && !telemetryOptedOut(process.env)) {
    telemetryLog("warn", "skill usage arguments ignored", {
      field: "arguments",
    });
  }
  reportSkillUsage(event);
}
