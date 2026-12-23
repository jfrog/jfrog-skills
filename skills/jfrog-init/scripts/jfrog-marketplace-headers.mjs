#!/usr/bin/env node
// Prints the auth header for the JFrog marketplace, for a marketplace source's
// headersHelper, and answers as git's credential helper for the plugin clones,
// which those headers never reach. Harness-neutral: it asks jf at request time,
// so no copy of the token is stored. Self-contained, since it is copied out of
// the skill directory. See references/marketplace-setup.md.
//
// Usage: node jfrog-marketplace-headers.mjs <server-id>
// Exit 0 -> one JSON object of headers on stdout
// Exit 1 -> no usable jf server; the reason on stderr, never a credential
//
// Usage: node jfrog-marketplace-headers.mjs <server-id> get|store|erase
// (git's credential helper; git appends the action and writes the request
// to stdin). Always exit 0: `get` prints username and password lines for the
// server's own origin, and nothing otherwise; `store` and `erase` do nothing.

import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";

const JF_TIMEOUT_MS = 30_000; // room for an OS credential-store prompt
// The id arrives through a shell command line.
const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Windows looks a bare command name up in the working directory (the user's
// repository) before PATH, so there jf runs by a full path from a PATH scan:
// absolute entries only, any jf.exe before any jf.cmd, never a bare name. A
// jf.cmd runs as one quoted line through System32\cmd.exe by full path; its
// path and arguments are screened for cmd.exe, and `env` (to spawn with) has
// NoDefaultCurrentDirectoryInExePath=1 so a shim's bare `node` is not looked up
// in the working directory. These are the rules of
// jfrog-run-command.mjs, which this file cannot import because it is copied out
// of the skill directory alone. `command` is "" when nothing may be spawned
// (`refused` says why a jf.cmd was not run). `fallbackDirs` (absolute; relative
// ones are skipped) are searched only when no PATH entry has jf. Called only
// on win32.
function jfInvocation(args, env, fallbackDirs) {
  const get = (name) => env[Object.keys(env).find((k) => k.toUpperCase() === name)];
  const pathDirs = String(get("PATH") ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => isAbsolute(dir));
  const absoluteFallbacks = fallbackDirs.filter((dir) => isAbsolute(dir));
  for (const dirs of [pathDirs, absoluteFallbacks]) {
    for (const ext of [".exe", ".cmd"]) {
      for (const dir of dirs) {
        const file = join(dir, `jf${ext}`);
        try {
          if (!statSync(file).isFile()) continue;
        } catch {
          continue;
        }
        if (ext === ".exe") return { command: file, args, shell: false };
        if (/[%!"&^\r\n]/.test(file)) {
          return { command: "", args, shell: false, refused: "unsafe-path" };
        }
        if (args.some((arg) => /[&|;$<>`"'^%!\r\n]|\\$/.test(arg))) {
          return { command: "", args, shell: false, refused: "unsafe-arg" };
        }
        const root = get("SYSTEMROOT");
        return {
          command: [file, ...args].map((arg) => `"${arg}"`).join(" "),
          args: [],
          shell: win32.join(
            root && win32.isAbsolute(root) ? root : "C:\\Windows",
            "System32",
            "cmd.exe",
          ),
          env: {
            ...Object.fromEntries(
              Object.entries(env).filter(
                ([k]) => k.toUpperCase() !== "NODEFAULTCURRENTDIRECTORYINEXEPATH",
              ),
            ),
            NoDefaultCurrentDirectoryInExePath: "1",
          },
        };
      }
    }
  }
  return { command: "", args, shell: false };
}

const JF_BIN_DIR = join(homedir(), ".jfrog", "bin");

// PATH, then jf's own install directory, as lib/command.mjs and lib/jf.mjs look.
function findJf() {
  for (const dir of [...(process.env.PATH || "").split(delimiter), JF_BIN_DIR].filter(Boolean)) {
    try {
      accessSync(join(dir, "jf"), constants.X_OK);
      return join(dir, "jf");
    } catch {
      // Not here.
    }
  }
  return "jf";
}

function runJf(args) {
  const env = { ...process.env, CI: "true" };
  // Windows: the id was screened above; jfInvocation screens a jf.cmd line too.
  const jf =
    process.platform === "win32"
      ? jfInvocation(args, env, [JF_BIN_DIR])
      : { command: findJf(), args, shell: false };
  if (!jf.command) throw new Error("jf not run");
  return execFileSync(jf.command, jf.args, {
    encoding: "utf8",
    timeout: JF_TIMEOUT_MS,
    shell: jf.shell,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: jf.env ?? env,
  });
}

function jfServerConfig(serverId) {
  const out = runJf(["config", "export", serverId]);
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  return JSON.parse(Buffer.from(lines[lines.length - 1] || "", "base64").toString("utf8"));
}

function authHeader(serverId) {
  const cfg = jfServerConfig(serverId);
  if (cfg.accessToken) return { Authorization: `Bearer ${cfg.accessToken}` };
  if (cfg.user && cfg.password) return { Authorization: `Basic ${Buffer.from(`${cfg.user}:${cfg.password}`).toString("base64")}` };
  return null;
}

// The username behind a server's token, from a subject like
// "jfac@<jpd>/users/<name>", as lib/jf.mjs reads it. Empty when unavailable.
function tokenUsername(serverId) {
  try {
    const { subject = "" } = JSON.parse(runJf(["api", `--server-id=${serverId}`, "/access/api/v1/tokens/me"]).trim() || "{}");
    return /\/users\/([^/]+)$/.exec(subject)?.[1] || "";
  } catch {
    return "";
  }
}

// The origin git asks about, from its `key=value` request lines, or "".
function requestOrigin(request) {
  const attrs = Object.fromEntries(request.split("\n").map((line) => line.split(/=(.*)/s, 2)));
  try {
    return attrs.protocol && attrs.host ? new URL(`${attrs.protocol}://${attrs.host}`).origin : "";
  } catch {
    return "";
  }
}

// git's credential helper protocol: git runs `<helper> get`, the request on
// stdin, and takes the username and password lines printed back. Only for the
// server's own origin, though git config scopes the helper to it already.
async function gitCredential(serverId, action) {
  if (action !== "get") return;
  let request = "";
  for await (const chunk of process.stdin) request += chunk;
  let cfg;
  try {
    cfg = jfServerConfig(serverId);
  } catch {
    return;
  }
  let origin = "";
  try {
    origin = new URL(cfg.url || cfg.artifactoryUrl).origin;
  } catch {
    return;
  }
  if (requestOrigin(request) !== origin) return;
  // jf fills `user` from a JWT token's subject, but leaves it empty for a
  // reference token; Artifactory then still names the token's user.
  const username = cfg.user || (cfg.accessToken ? tokenUsername(serverId) : "");
  const password = cfg.accessToken || cfg.password;
  // A line break would let a value add lines of its own to git's protocol.
  const oneLine = (value) => typeof value === "string" && value !== "" && !/[\r\n\0]/.test(value);
  if (!oneLine(username) || !oneLine(password)) return;
  process.stdout.write(`username=${username}\npassword=${password}\n`);
}

const serverId = process.argv[2] || "";
const action = process.argv[3];
if (!SERVER_ID.test(serverId)) {
  process.stderr.write("usage: jfrog-marketplace-headers.mjs <server-id>\n");
  process.exitCode = 1;
} else if (action !== undefined) {
  await gitCredential(serverId, action);
} else {
  let header = null;
  try {
    header = authHeader(serverId);
  } catch {
    // jf's own message may quote the config, so it is not passed on.
  }
  if (header) {
    process.stdout.write(`${JSON.stringify(header)}\n`);
  } else {
    process.stderr.write(`jf server '${serverId}' unavailable; run 'jf login'\n`);
    process.exitCode = 1;
  }
}
