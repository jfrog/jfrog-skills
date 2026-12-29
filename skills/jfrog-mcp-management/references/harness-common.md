# Harness config — common + routing

Reference for the Install, List, and Remove flows of the
`jfrog-mcp-management` skill.

The Agent Guard workflow is identical on every harness. The parts that vary —
config file path, top-level JSON key, env/secret reference syntax, and
enable/restart/verify — are split into **one file per harness**. Read this file
plus **exactly one** harness file; do NOT open the others.

## Step A — detect the harness and open ONE file

The `CLAUDECODE` / `CURSOR_*` / `CODEX_*` / `OPENCODE` signals below
mirror `../../jfrog/scripts/check-environment.mjs` `detectHarness()`; the
`TERM_PROGRAM=vscode` editor hint is **not** in that script, and the script
has no reliable signal for Devin and Kiro. Each row's signal is **self-contained and
non-overlapping**, so detection does not depend on evaluation order. The VS
Code harness file is for the VS Code **Local** harness; the VS Code Copilot
harness and the Copilot CLI use harness-copilot.md.

1. Run `node "<skill_path>/../jfrog/scripts/check-environment.mjs"` and parse `tool=<name>` from
   the User-Agent line. When `tool` is `claude` or `cursor`, that matches the
   Claude or Cursor row below — open that harness file. This call also
   satisfies the Prerequisites environment check — capture/export
   `JFROG_CLI_USER_AGENT` from it here too, rather than calling the script
   again later.
2. Otherwise other `tool` values, `unknown`, or a missing `tool` are not enough
   — **match this table**. Use how your system prompt identifies you plus any
   environment variables that matching row lists. If row matches → open that file.
   Unsure → step 3. Sure none apply → harness-fallback.md.
3. If detection is still not conclusive, ASK the user which agent/editor they
   are in — do not guess, and do not read multiple harness files.

| Detected harness | Signal (self-contained) | Read THIS file (and no other harness file) |
| --- | --- | --- |
| Claude Code | `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` env var | harness-claude.md |
| Codex | `CODEX_SANDBOX` / `CODEX_THREAD_ID` / `CODEX_CI` | harness-codex.md |
| Cursor | `CURSOR_AGENT` / `CURSOR_CLI` / `CURSOR_TRACE_ID` env var | harness-cursor.md |
| OpenCode | `OPENCODE` | harness-opencode.md |
| Copilot | `COPILOT_AGENT_SESSION_ID` or `COPILOT_CLI` env var (the VS Code Copilot harness sets both, along with `AI_AGENT=github_copilot_vscode_agent`), **or** `COPILOT_AGENT=1` **and** `AI_AGENT` is not `github_copilot_vscode_agent` (the VS Code Local harness sets `COPILOT_AGENT=1` and that `AI_AGENT`, but neither of the first two) **and no `CODEX_*` / `OPENCODE` / `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT` / `CURSOR_*` var is set** | harness-copilot.md |
| Devin | Your system prompt / system instructions identify you as **Devin** (Devin Desktop / Devin Local / Devin CLI / Cognition). | harness-devin.md |
| Kiro | Your system prompt / system instructions identify you as **Kiro** (Kiro IDE / `kiro-cli`). | harness-kiro.md |
| Junie | Your system prompt / system instructions identify you as **Junie** (JetBrains IDE panel / Junie CLI). | harness-junie.md |
| VS Code editor | `TERM_PROGRAM=vscode` **and `TERM_PROGRAM` is not `kiro`** **and no `CURSOR_*` var is set** **and no `OPENCODE` var is set** **and no `CODEX_*` var is set** **and no `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT` var is set** **and no `GEMINI_CLI` / `GOOSE_TERMINAL` / `COPILOT_CLI` var is set** **and** your system prompt / system instructions do **not** identify you as Devin, Kiro, or Junie | harness-vscode.md |
| anything else | none of the above | harness-fallback.md |

Once you know your harness, use ONLY these fields from its file: `Config files`
(path + scope), `Top-level key`, `Value reference` (env/secret syntax), `Full
entry shape`, `Enable`, `Restart`, `List installed`, `Verify`. Every step in
SKILL.md that says "per harness-config" means: use the value from your one harness file.

## Common — identical on every harness

These do not vary; the harness file only overrides the pieces above.

**The Agent Guard entry** is in your harness file's "Full entry shape". Copy
it exactly: same argument tokens, same order, same `_JF_ARGS`. Fill in the
`<...>` values, and add one `env` line for each required input, written as your
harness file's "Value reference" says (including where a `Bearer ` prefix
goes). Never type the Agent Guard package yourself. What varies per
harness is **how the entry is written** — the wrapping top-level key, the
value-reference syntax, and the entry *shape* itself (the transport field, and
whether `command`/`args` are separate; e.g. **Codex** uses TOML with no `type`,
and **OpenCode** merges `command`+`args` into a single `command` array).

- `"type": "stdio"` always — never `"http"`, `"sse"`, or a top-level `"url"`
  (those bypass the Agent Guard) — **unless your harness file defines a
  "Gateway entry shape" and `--inspect` returned `routing.target: "gateway"`
  with a non-empty `routing.url`.**
  That entry points at the tenant's own JFrog Platform, which applies the same
  approval and tool policy the Agent Guard would, so it is not a bypass. Every
  other remote entry remains forbidden.
- `--yes` and `--registry <URL>` MUST come first in `args`, before the package.
- `--server <SERVER_ID>` is always in `args`: the AI Governance server's ID
  from [agent-guard-common.md](agent-guard-common.md) Pre-flight — never an
  MCP name, never a URL.
- **NEVER put `--project` or `--mcp` in `args`.** Those flags are for catalog
  CLI calls only (`--inspect` / `--list-available` / `--login`). In the config
  entry, project + package belong exclusively in `_JF_ARGS`:
  `project=<JFROG_PROJECT_KEY>&mcp=<spec.packageName>`.
  - Wrong: `"args": […, "--project", "da", "--mcp", "kubernetes-mcp-server"]`
  - Right: `"args": […, "--server", "<SERVER_ID>"]` with
    `"env": { "_JF_ARGS": "project=da&mcp=kubernetes-mcp-server", … }`
- Never write a raw secret — always a value reference in the harness's syntax.
- `_JF_ARGS` values are substituted raw (no URL-encoding), which is safe only
  because both are free of query-string reserved chars (`&`, `=`, `+`, space): a
  JFrog project key is lowercase alphanumerics/hyphens, and `spec.packageName`
  adds only `@ . /`. Never substitute any other value into `_JF_ARGS`.

**Success criterion (every harness):** success = at least one upstream tool
from that server that you can see or call, not a connected/running
indicator. Agent Guard can show connected with 0 upstream tools.
`enable_<slug>_tools` starts that server's OAuth login (Step 5) — invoke
it, then re-check. It is not an upstream tool.

1. If you can already see or call at least one upstream tool from this
   server, that is success. Stop. Do not ask the user to check a tool
   count for you; tools you can already use are enough.
2. If you cannot, that is not a failure. Some harnesses inject tools as
   soon as the MCP is up; some only after Restart. Follow the **Verify**
   section in the harness file. Ask the user only when that section
   tells you to.

Still no tools after that check: not success, not a diagnosis — follow
[Connected but 0 tools](key-rules-and-troubleshooting.md#connected-but-0-tools).
Do not invent another debug path until that section is finished.

**OAuth cache (every harness):** OAuth `--login` caches tokens in
`~/.jfrog/jfrogmcp.conf.json` regardless of harness; removal cleanup of that
file is the same everywhere (see SKILL.md Remove).
