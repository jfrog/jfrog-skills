// command.mjs — finds the binary behind a command name on PATH, and launches it.

import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { dirname, join, delimiter } from "node:path";

import { bundledNpmInvocation, cmdExePath, cmdInvocation, resolveCommandPath } from "../jfrog-run-command.mjs";

// Prepends `dir` to the current process's PATH if it isn't already
// present. Shared by every self-heal that needs this (selfHealPath()
// in jf.mjs, jfrog-install-jf-cli.mjs's selfHealNpmPath()) so the split/
// includes/prepend mechanics can't drift between the two — they differ
// only in *which* directory they're healing onto PATH.
export function prependToPathIfMissing(dir) {
  if (!dir) return;
  const dirs = (process.env.PATH || "").split(delimiter);
  if (!dirs.includes(dir)) {
    process.env.PATH = `${dir}${delimiter}${process.env.PATH || ""}`;
  }
}

// A pure-Node PATH scan — no external binary at all, so this can't be
// a shell-injection-shaped pattern (no `shell: true`, unlike the old
// `command -v` implementation) AND can't false-negative on a minimal
// image missing `which`/`where` (unlike a naive fix that just swapped in
// those external binaries instead).
export function commandExists(command) {
  return resolveBinaryDir(command) !== "";
}

// Same PATH scan as commandExists() and resolveBinaryDir(), but returns the
// full matched path (dir + filename, e.g. `...\jf.cmd` on Windows) instead of
// just the directory — callers spawn that literal path.
//
// On Windows the lookup is jfrog-run-command.mjs's: a bare name would be looked
// up in the working directory (the user's repo) first.
export function resolveBinaryPath(command, env = process.env, platform = process.platform) {
  if (platform === "win32") return resolveCommandPath(command, env);
  const dirs = (env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = join(dir, command);
    try {
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      // Not in this PATH entry — keep looking.
    }
  }
  return "";
}

// Same PATH scan as commandExists(), but returns the directory the
// binary actually resolves to (first hit wins, same as PATH resolution
// order) instead of a boolean. jfrog-install-jf-cli.mjs's Plan B retry
// guard needs to know WHERE the currently-resolving `jf` lives — inside
// npm's own global bin, or shadowed by something earlier on PATH (a
// Homebrew/version-manager install) — not just whether `jf` resolves at
// all.
export function resolveBinaryDir(command) {
  const full = resolveBinaryPath(command);
  return full ? dirname(full) : "";
}

// Node refuses to spawn a Windows `.cmd` shim without a shell (its fix for
// CVE-2024-27980). `shell` is then System32\cmd.exe by full path, not ComSpec,
// and launch() builds the one quoted line it runs: callers must screen their
// args. On Windows an unfound command has an empty `target`, never the bare
// name (Windows would look it up in the working directory); elsewhere the bare
// name stays, so the spawn ENOENTs.
export function resolveCommand(command, env = process.env, platform = process.platform) {
  const path = resolveBinaryPath(command, env, platform);
  const win = platform === "win32";
  return {
    command,
    target: path || (win ? "" : command),
    shell: win && path.endsWith(".cmd") ? cmdExePath(env) : false,
    found: path !== "",
  };
}

// The file, args and spawn options (shell, windowsHide, env) for a resolved
// command: spawn with `{ ...yourOptions, ...spawnOptions }`. `env` is the one the
// child gets; pass your own here, not to the spawn. Throws an ENOENT error when
// Windows found nothing, and refuses a .cmd path or arg cmd.exe could act on.
export function launch({ command, target, shell }, args, env = process.env) {
  if (!target) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
  if (!shell) return { file: target, args, spawnOptions: { shell: false, windowsHide: true, env } };
  const line = cmdInvocation(target, args, env);
  if (line.refused) {
    // Only jf is told to install an .exe: launch also runs claude and npm.
    const install = command === "jf" ? "Install jf.exe, or " : "";
    const why =
      line.refused === "unsafe-path"
        ? `the path to ${command}.cmd has a character cmd.exe would act on. ${install ? install + "move" : "Move"} ${command}.cmd to a path without it.`
        : `an argument has a character cmd.exe would act on.${install ? " Install jf.exe, or use a value without it." : ""}`;
    throw Object.assign(new Error(`refusing shell-unsafe ${command}: ${why}`), { code: "EINVAL" });
  }
  return { file: line.command, args: [], spawnOptions: line.spawnOptions };
}

// launch() for npm; on Windows, when npm's own script is beside node.exe,
// node runs it by full path (no cmd.exe, nothing to screen).
export function launchNpm(args, opts) {
  const bundled = bundledNpmInvocation(args, opts);
  if (bundled) return { file: bundled.command, args: bundled.args, spawnOptions: bundled.spawnOptions };
  const env = opts?.env ?? process.env;
  return launch(resolveCommand("npm", env), args, env);
}

// Reports the outcome instead of throwing, so a caller can show the CLI's own
// message; execFileSync discards stdout on failure. A killed child leaves status
// null and both streams empty, so the reason goes into `out`.
export function runCommand(resolved, args, { timeoutMs }) {
  const { command } = resolved;
  let spawn;
  try {
    spawn = launch(resolved, args);
  } catch (err) {
    return { ok: false, out: `${err.message}\n`, stdout: "" };
  }
  // launch() refuses a .cmd path or arg cmd.exe could act on; a caller whose
  // args come from outside still validates them first (see claude.mjs's
  // SHELL_UNSAFE check before calling this).
  const result = spawnSync(spawn.file, spawn.args, { encoding: "utf8", timeout: timeoutMs, ...spawn.spawnOptions });
  let out = `${result.stdout || ""}${result.stderr || ""}`;
  if (result.error) {
    out += result.error.code === "ETIMEDOUT"
      ? `${command} did not respond within ${timeoutMs / 1000}s and was terminated.\n`
      : `${result.error.message}\n`;
  }
  return { ok: result.status === 0, out, stdout: result.stdout || "" };
}
