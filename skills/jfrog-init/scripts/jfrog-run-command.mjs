// Runs a command by a full path, never by a bare name.
//
// Windows looks a bare command name up in the working directory before PATH,
// and skill scripts run with the user's repository as the working directory, so
// a repository that ships jf.exe or npm.cmd must never be run. Windows only; on
// macOS and Linux the bare name is kept.
//
// The path comes from our own PATH scan: absolute entries only, `<name>.exe`
// anywhere before any `<name>.cmd`, nothing else (no .bat, no .com). A `.cmd`
// runs as one quoted line through System32\cmd.exe by full path, so its path
// and arguments are screened for cmd.exe.
//
// npm and npx are the exception: when npm's own script (npm-cli.js, npx-cli.js)
// sits beside node.exe they run as node by full path with that script, no
// cmd.exe and no screen. Otherwise they use the lookup above.
//
// A shim that starts `node` by a bare name would have cmd.exe look in the
// working directory first, so a .cmd runs with NoDefaultCurrentDirectoryInExePath=1
// in its environment. Use spawnJfSync or spawnNpxSync where they fit; the
// invocation functions return the same lookup as data, with everything the
// spawn call needs in `spawnOptions`, for a caller that must control the spawn.
//
// The source is scripts/jfrog-run-command.mjs. `make sync-scripts` copies it
// into the skills listed in dev/sync-scripts.txt; edit only the source.

import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, isAbsolute, join, win32 } from "node:path";

const CMD_PATH_UNSAFE = /[%!"&^\r\n]/;
export const CMD_ARG_UNSAFE = /[&|;$<>`"'^%!\r\n]|\\$/;

// Windows env keys are case-insensitive; a copied env object is not.
function envValue(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

// A copy of `env` with the switch that stops cmd.exe searching the working
// directory for a bare command name. A key of that name in another case is
// replaced, not kept beside it.
function withoutCwdLookup(env) {
  const copy = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== "NODEFAULTCURRENTDIRECTORYINEXEPATH") {
      copy[key] = value;
    }
  }
  copy.NoDefaultCurrentDirectoryInExePath = "1";
  return copy;
}

// What a spawn call needs for a command run with `shell` (a cmd.exe path or
// false). Only cmd.exe gets the switch.
function spawnOptionsFor(shell, env) {
  return { shell, windowsHide: true, env: shell ? withoutCwdLookup(env) : env };
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The .exe or .cmd to run for `name` by the Windows rules, or "". Absolute
// `fallbackDirs` are searched only when no PATH entry has the command; relative
// ones are skipped.
export function resolveCommandPath(name, env = process.env, fallbackDirs = []) {
  const pathDirs = String(envValue(env, "PATH") ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => isAbsolute(dir));
  const absoluteFallbacks = fallbackDirs.filter((dir) => isAbsolute(dir));
  for (const dirs of [pathDirs, absoluteFallbacks]) {
    for (const ext of [".exe", ".cmd"]) {
      for (const dir of dirs) {
        const file = join(dir, name + ext);
        if (isFile(file)) return file;
      }
    }
  }
  return "";
}

export function cmdExePath(env = process.env) {
  const root = envValue(env, "SYSTEMROOT");
  const systemRoot = root && win32.isAbsolute(root) ? root : "C:\\Windows";
  return win32.join(systemRoot, "System32", "cmd.exe");
}

// How to spawn the .cmd at `path` with `args`: one quoted line, no args array,
// so spaces survive. `command` is "" and `refused` is set when cmd.exe could
// act on the path or an argument. Otherwise `spawnOptions` is what to spawn with.
export function cmdInvocation(path, args, env = process.env) {
  if (CMD_PATH_UNSAFE.test(path)) {
    return { command: "", args, shell: false, refused: "unsafe-path" };
  }
  if (args.some((arg) => CMD_ARG_UNSAFE.test(arg))) {
    return { command: "", args, shell: false, refused: "unsafe-arg" };
  }
  const shell = cmdExePath(env);
  return {
    command: [path, ...args].map((arg) => `"${arg}"`).join(" "),
    args: [],
    shell,
    spawnOptions: spawnOptionsFor(shell, env),
  };
}

// `{ command, args, shell, spawnOptions }` for spawnSync/execFileSync: spawn with
// `{ ...yourOptions, ...spawnOptions }`. `command` is "" and there are no
// `spawnOptions` when nothing may be spawned: `name` was not found, or `refused`
// is set. For a caller that does not need to control the spawn, spawnJfSync and
// spawnNpxSync do all of this.
export function commandInvocation(
  name,
  args,
  env = process.env,
  platform = process.platform,
  fallbackDirs = [],
) {
  if (platform !== "win32") {
    return {
      command: name,
      args,
      shell: false,
      spawnOptions: spawnOptionsFor(false, env),
    };
  }
  const path = resolveCommandPath(name, env, fallbackDirs);
  if (!path) return { command: "", args, shell: false };
  if (!path.endsWith(".cmd")) {
    return {
      command: path,
      args,
      shell: false,
      spawnOptions: spawnOptionsFor(false, env),
    };
  }
  return cmdInvocation(path, args, env);
}

// On Windows, node by full path with npm's own script for `name` ("npm" or
// "npx") when it is beside node.exe, else null. No shell, so nothing to screen.
// `platform`, `execPath` and `exists` are injectable for tests.
function bundledScriptInvocation(
  name,
  args,
  {
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    exists = isFile,
  } = {},
) {
  if (platform !== "win32") return null;
  const cli = win32.join(
    win32.dirname(execPath),
    "node_modules",
    "npm",
    "bin",
    `${name}-cli.js`,
  );
  if (!exists(cli)) return null;
  return {
    command: execPath,
    args: [cli, ...args],
    shell: false,
    spawnOptions: spawnOptionsFor(false, env),
  };
}

// npm's own script run by node when it is beside node.exe on Windows, else null.
export function bundledNpmInvocation(args, opts) {
  return bundledScriptInvocation("npm", args, opts);
}

// Like commandInvocation for npm or npx, but on Windows runs node by full path
// with npm's own script when it is beside node.exe.
function bundledOrLookup(
  name,
  args,
  {
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    exists = isFile,
  } = {},
) {
  return (
    bundledScriptInvocation(name, args, { env, platform, execPath, exists }) ??
    commandInvocation(name, args, env, platform)
  );
}

// commandInvocation for npm, via npm's own script beside node.exe on Windows.
export function npmInvocation(args, opts) {
  return bundledOrLookup("npm", args, opts);
}

// commandInvocation for npx, via npx's own script beside node.exe on Windows.
export function npxInvocation(args, opts) {
  return bundledOrLookup("npx", args, opts);
}

// `error.code` of a spawn result for a command that was found but not run.
export const CMD_REFUSED = "ECMDREFUSED";

// A failed spawnSync result for a command that was not spawned: ENOENT when
// `name` was not found, else CMD_REFUSED with `error.refused` saying why.
function notSpawned(name, refused) {
  const error = refused
    ? Object.assign(new Error(`${name} not run: ${refused} for cmd.exe`), {
        code: CMD_REFUSED,
        refused,
      })
    : Object.assign(new Error(`spawn ${name} ENOENT`), { code: "ENOENT" });
  return {
    pid: 0,
    output: [],
    stdout: "",
    stderr: "",
    status: null,
    signal: null,
    error,
  };
}

// Finds the command with `lookup` and runs it with spawnSync. `options` are
// spawnSync's, plus `fallbackDirs` (for jf only; the npx lookup takes none),
// `platform` and `spawnSyncFn` for the lookup and for tests.
function spawnLookedUp(name, lookup, options = {}) {
  const {
    fallbackDirs,
    platform,
    spawnSyncFn = spawnSync,
    ...spawnOpts
  } = options;
  const invocation = lookup(
    spawnOpts.env ?? process.env,
    platform,
    fallbackDirs,
  );
  if (!invocation.command) return notSpawned(name, invocation.refused);
  return spawnSyncFn(invocation.command, invocation.args, {
    ...spawnOpts,
    ...invocation.spawnOptions,
  });
}

// The recommended way to run jf: spawnSync's result, or a failed one (see
// notSpawned) when jf was not found or was refused. `options.env` is used for the
// lookup and for the child.
export function spawnJfSync(args, options) {
  return spawnLookedUp(
    "jf",
    (env, platform, fallbackDirs) =>
      commandInvocation("jf", args, env, platform, fallbackDirs),
    options,
  );
}

// The same for npx.
export function spawnNpxSync(args, options) {
  return spawnLookedUp(
    "npx",
    (env, platform) => npxInvocation(args, { env, platform }),
    options,
  );
}
