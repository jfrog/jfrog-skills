#!/usr/bin/env node
// Prints the Agent Guard --client for the harness this runs in: claude-code, cursor or vscode.
// Any other or unknown harness: prints nothing and exits 1. Signals follow detectHarness() in
// jfrog-init/scripts/jfrog-resolve-mcp-config.mjs, without its JFROG_INIT_HARNESS override.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

// VS Code forks set VS Code's own variables, so their install path tells them apart.
function askpassHas(env, ...parts) {
  return ["VSCODE_GIT_ASKPASS_MAIN", "VSCODE_GIT_ASKPASS_NODE"].some((key) => {
    const p = (env[key] || "").toLowerCase().replaceAll("\\", "/");
    return parts.some((part) => p.includes(part));
  });
}

// Copilot Chat in VS Code hides most VS Code variables but names itself. Same name rule as
// foldAgentName and knownAgentKey in check-environment.mjs: only the version is dropped.
function isCopilotChat(env) {
  return [env.AI_AGENT, env.AGENT].some(
    (v) =>
      String(v || "")
        .trim()
        .toLowerCase()
        .split("@")[0]
        .replace(/_[0-9].*$/s, "")
        .replaceAll("_", "-") === "github-copilot-vscode-agent",
  );
}

// Priority order: agents' own variables first, then editor terminals. VS Code forks come
// before vscode.
const SIGNALS = [
  ["codex", (e) => e.CODEX_SANDBOX || e.CODEX_THREAD_ID || e.CODEX_CI],
  [
    "claude-code",
    (e) => e.CLAUDECODE || e.CLAUDE_CODE_ENTRYPOINT || e.CLAUDE_CODE_SESSION_ID,
  ],
  // The VS Code Copilot harness sets COPILOT_AGENT_SESSION_ID (the Local harness does not). Migrate
  // doesn't support its files yet, so it must not pass as VS Code: any other supported signal fails closed.
  ["copilot", (e) => e.COPILOT_AGENT_SESSION_ID],
  // Copilot Chat's own id, so it outranks a Cursor terminal VS Code was started from.
  ["vscode", isCopilotChat],
  [
    "cursor",
    (e) =>
      e.CURSOR_AGENT ||
      e.CURSOR_CLI ||
      e.CURSOR_TRACE_ID ||
      e.TERM_PROGRAM === "cursor" ||
      askpassHas(e, "/cursor.app", "/cursor/resources", "/.cursor-server"),
  ],
  ["opencode", (e) => e.OPENCODE || e.OPENCODE_SESSION_ID],
  ["junie", (e) => e.JUNIE_DATA || e.JUNIE_SHIM_PATH],
  [
    "kiro",
    (e) =>
      e.TERM_PROGRAM === "kiro" ||
      askpassHas(e, "/kiro.app", "/kiro/resources", "/.kiro-server"),
  ],
  [
    "windsurf",
    (e) =>
      e.WINDSURF_CASCADE_TERMINAL ||
      askpassHas(
        e,
        "/windsurf.app",
        "/windsurf/resources",
        "/.windsurf-server",
      ),
  ],
  [
    "other",
    // Copilot Chat in VS Code also sets COPILOT_CLI; only the standalone Copilot CLI is "other".
    (e) =>
      OTHER_AGENT_VARS.some(
        (key) => e[key] && !(key === "COPILOT_CLI" && isCopilotChat(e)),
      ),
  ],
  [
    "vscode",
    (e) =>
      e.VSCODE_PID ||
      e.TERM_PROGRAM === "vscode" ||
      askpassHas(
        e,
        "/visual studio code",
        "/microsoft vs code",
        "/.vscode-server",
        "/code/resources",
      ),
  ],
];

// Other agents, from check-environment.mjs. Inside a VS Code or Cursor terminal they must not
// pass as that editor.
const OTHER_AGENT_VARS = [
  "GEMINI_CLI",
  "GOOSE_TERMINAL",
  "COPILOT_CLI",
  "KILO_PID",
  "ROO_ACTIVE",
  "CLINE_ACTIVE",
  "AMP_CURRENT_THREAD_ID",
  "AUGMENT_AGENT",
  "QWEN_CODE",
  "CRUSH",
  "IFLOW_CLI",
  "TRAE_AI_SHELL_ID",
  "ANTIGRAVITY_AGENT",
];
// No "copilot": VS Code Copilot Chat runs its own copilot binary. The Copilot CLI sets COPILOT_CLI.
const OTHER_AGENT_PROCESS =
  /(^|\/)(kiro-cli|devin|codex|opencode|gemini|goose|amp|aider|qwen|crush|junie)(\.exe)?$/;

// The harness a process belongs to, from its executable path or name. Forks first.
const APPS = [
  ["claude-code", /(^|\/)claude(\.exe)?$/],
  ["cursor", /\/cursor\.app\/|cursor helper|(^|\/)cursor(\.exe)?$/],
  ["kiro", /\/kiro\.app\/|kiro helper|(^|\/)kiro(\.exe)?$/],
  ["windsurf", /\/windsurf\.app\/|windsurf helper|(^|\/)windsurf(\.exe)?$/],
  [
    "vscode",
    /visual studio code|microsoft vs code|\.vscode-server|code((-| - )insiders)? helper|(^|\/)code((-| - )insiders)?(\.exe)?$/,
  ],
];

// Windows: the whole process table in one call, as "pid<TAB>parent pid<TAB>executable".
const WIN_PROCESSES =
  'Get-CimInstance Win32_Process | ForEach-Object { "{0}`t{1}`t{2}" -f ' +
  "$_.ProcessId, $_.ParentProcessId, $(if ($_.ExecutablePath) { $_.ExecutablePath } else { $_.Name }) }";

// Executables from pid up, lowercase with forward slashes, from WIN_PROCESSES output.
export function walkProcessTable(text, pid) {
  const table = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [id, parent, exe] = line.split("\t");
    if (exe) {
      table.set(Number(id), {
        parent: Number(parent),
        exe: exe.trim().toLowerCase().replaceAll("\\", "/"),
      });
    }
  }
  const chain = [];
  for (let i = 0; i < 12 && table.has(pid); i++) {
    const p = table.get(pid);
    chain.push(p.exe);
    if (p.parent === pid) break;
    pid = p.parent;
  }
  return chain;
}

// Process executables from the parent up. Empty when they can't be read.
// Full paths, so an empty or changed PATH still finds them.
export function ancestors() {
  if (process.platform === "win32") {
    const powershell = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    try {
      const out = execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", WIN_PROCESSES],
        { timeout: 15000, windowsHide: true },
      ).toString();
      return walkProcessTable(out, process.ppid);
    } catch {
      return [];
    }
  }
  const ps = ["/bin/ps", "/usr/bin/ps"].find((p) => existsSync(p)) || "ps";
  const chain = [];
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    let line;
    try {
      line = execFileSync(ps, ["-o", "ppid=,comm=", "-p", String(pid)])
        .toString()
        .trim();
    } catch {
      break;
    }
    const m = line.match(/^(\d+)\s+(.*)$/);
    if (!m) break;
    chain.push(m[2].toLowerCase());
    pid = Number(m[1]);
  }
  return chain;
}

// The nearest editor app among the ancestors, or "". An agent CLI nearer than the editor is
// what runs this, so it is "other".
function editorApp(chain) {
  for (const comm of chain) {
    if (OTHER_AGENT_PROCESS.test(comm)) return "other";
    const app = APPS.find(([, re]) => re.test(comm));
    if (app) return app[0];
  }
  return "";
}

export function detect(env, chain) {
  const found = [
    ...new Set(SIGNALS.filter(([, on]) => on(env)).map(([name]) => name)),
  ];
  const app = editorApp(chain);
  // Another agent runs this, even in an editor terminal that set the editor's variables.
  if (app === "other" || found.includes("other")) return "";
  // No variable left (Copilot Chat hides them): the editor process decides.
  if (found.length === 0) return app;
  // A VS Code fork can look like VS Code from its variables alone (Copilot Chat in Kiro too).
  if (found[0] === "vscode" && ["kiro", "windsurf"].includes(app)) return app;
  // Copilot Chat's id, but the process tree shows another editor (Copilot in Cursor): fail closed.
  if (found[0] === "vscode" && isCopilotChat(env) && app && app !== "vscode")
    return "";
  if (found[0] === "vscode" && found.length === 1) return app || "vscode";
  if (found.length === 1) return found[0];
  // Several: the priority order decides between supported harnesses (an agent's own variable,
  // like CLAUDECODE, outranks the editor terminal it runs in). Any unsupported one: fail closed.
  // Intended trade-off: a Cursor started from a Claude Code shell inherits CLAUDECODE and reads
  // as claude-code; npm Claude Code runs as node, so the process tree can't tell the two apart.
  return found.every((name) => SUPPORTED.includes(name)) ? found[0] : "";
}

const SUPPORTED = ["claude-code", "cursor", "vscode"];

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const harness = detect(process.env, ancestors());
  if (SUPPORTED.includes(harness)) {
    process.stdout.write(harness + "\n");
  } else {
    process.exitCode = 1;
  }
}
