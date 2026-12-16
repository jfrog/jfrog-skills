# Harness: Claude Code

Claude Code-specific config for the `jfrog-mcp-management` skill. Read this
together with [harness-common.md](harness-common.md) (shared entry rules and
success criterion). You reached this file because the harness is Claude Code
(`CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT`).

## Config files

- **Default scope: project.** `.mcp.json` in the project root — shareable via
  git. Create if missing: `{ "mcpServers": {} }`.
- **User (global):** `~/.claude.json`, top-level `mcpServers`. Use ONLY if the
  user says "personal only" / "do not commit". Do NOT use
  `projects.<path>.mcpServers` — that subkey is per-project runtime state, not a
  registry.
- Do not ask which scope unless the user brings it up.

## Top-level key

`mcpServers`

## Value reference (env / secrets)

Plain `${VAR_NAME}`, resolved from the shell that launched Claude Code. For
`Bearer` headers: `"Bearer ${TOKEN}"`. The user must export the variable in the
launching shell (see [persisting-env-vars.md](persisting-env-vars.md)); values
are picked up on next launch. Never write a raw secret — always `${VAR}`.

## Full entry shape

The Agent Guard entry. Copy it byte for byte: same argument tokens, same order,
same `_JF_ARGS`, and the same `@jfrog/agent-guard@1.35.0`. Fill in the `<...>`
values, and add one `env` line for each required input, written as "Value
reference" above says (`"Bearer ${TOKEN}"` for a Bearer header). The version is fixed because admins allow this exact command in
managed settings (`allowedMcpServers` → `serverCommand`); any other version or
token order does not match, and Claude Code hides the server.

```json
{
  "mcpServers": {
    "<spec.packageName>": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "--yes",
        "--registry",
        "<REGISTRY_URL>",
        "@jfrog/agent-guard@1.35.0",
        "--server",
        "<SERVER_ID>"
      ],
      "env": {
        "_JF_ARGS": "project=<JFROG_PROJECT_KEY>&mcp=<spec.packageName>",
        "<ENV_VAR_OR_HEADER_NAME>": "${<ENV_VAR_OR_HEADER_NAME>}"
      }
    }
  }
}
```

**Registry override:** if `JFROG_AGENT_GUARD_REPO` is set, `<REGISTRY_URL>` is
that value, so the entry's registry will not match an admin allowlist written
for the default registry. Keep the override, and warn the user that Claude
Code hides the server unless their admin allows that registry.

## Gateway entry shape

Use this shape ONLY when Step 2's `--inspect` output carried
`routing.target: "gateway"` and a non-empty `routing.url`. In every other case,
whatever the output looked like, write the Agent Guard entry from
**Full entry shape** above instead, exactly as you would if this
section did not exist. Never infer this from a URL that looks like a Gateway
URL.

```json
{
  "mcpServers": {
    "<spec.packageName>": {
      "type": "http",
      "url": "<routing.url, copied verbatim>"
    }
  }
}
```

- The entry **key** is the raw, unencoded `spec.packageName` — the same key the
  Agent Guard entry uses.
- `url` is `routing.url` copied verbatim. Never build it, never normalise it,
  never re-encode it, never append a path. It always points at the tenant's own
  JFrog Platform. Its last segment is the MCP's registry id: an opaque id in the
  URL-safe base64 alphabet (`A-Z a-z 0-9 - _`), so it never needs escaping.
  Agent Guard checks it before returning a URL.
- No `command`, no `args`, no `env`, no `${VAR}` — the Gateway holds the
  upstream credential, so there is nothing for the user to export. A `${VAR}` in
  a Gateway entry is a bug.
- Skip Install Step 5 (`--login`): OAuth runs between Claude Code and the
  Gateway on first use, not against the upstream.
- Enable, Restart and Verify are unchanged, including the ≥1-tool criterion.
- Write the entry in every case — never stop the add over a managed policy.
  After writing it, tell the user: managed Claude settings must list the copied
  `serverUrl` in `allowedMcpServers`; if that list does not include the URL,
  Claude Code rejects the server on first use.

## Enable

Only for an entry written to the project `.mcp.json`: `enabledMcpjsonServers`
approves only project `.mcp.json` entries. A user-scope entry (`~/.claude.json`)
needs no pre-approval, so skip this section for it.

Pre-approval skips the per-server prompt. Ask the user first, with exactly
these choices: **Yes, just me** / **Yes, team-wide** / **No**, whether to
pre-approve `<spec.packageName>`; edit nothing before they answer.

- **No** → write nothing. Claude Code asks on relaunch, unless an existing
  approval already covers this name (see
  [Approval / stuck-state precedence](#approval--stuck-state-precedence)).
- **Yes, just me** → edit `<cwd>/.claude/settings.local.json` (create as `{}`
  if missing): remove the package from `disabledMcpjsonServers`, add it to
  `enabledMcpjsonServers`.
- **Yes, team-wide** → make the same edit in the team-wide (committed)
  `<cwd>/.claude/settings.json`.
- After writing, tell the user the undo for what this run changed only: if
  this run added the name to `enabledMcpjsonServers`, remove it from there; if
  this run removed it from `disabledMcpjsonServers`, put it back. If the name
  was already approved in that file, there is nothing to undo; say so.

If the write fails (permissions, missing dir), continue — the user approves the
prompt on relaunch.

## Restart

`/exit` or `/reload-plugins` in the same directory. On first launch accept the
workspace-trust prompt; if pre-approval succeeded the per-server prompt is
skipped, otherwise approve the server.

## List installed

`claude mcp list` for live connection status (one row per server). For JFrog
metadata, read `mcpServers` from `.mcp.json` (project) and `~/.claude.json`
(user).

## Verify

If you can already see or call at least one upstream tool from this
server, skip this check. Otherwise: you run `/mcp` → **drill into the
server entry** (arrow into it, not just the top-level row) → read
`Capabilities:`. Do not ask the user to report `Capabilities:`.

Success: `Capabilities:` lists at least one upstream tool. Top-level `✓ connected`
alone is not success (green whenever the proxy started).

Empty tool list: not success, not a diagnosis — follow
[Connected but 0 tools](key-rules-and-troubleshooting.md#connected-but-0-tools).
Do not invent another debug path until that section is finished.

## Blocked by managed settings

If an MCP is missing from `claude mcp list` / `/mcp`, or adding it fails with
`Cannot add MCP server "<n>": not allowed by enterprise policy`, an admin policy
may block it. A missing entry can also be pending approval (Claude Code asks on
relaunch) or a JSON parse error (an undefined `${VAR}` in the entry): check
those two first. Do not decide why the MCP is blocked. Tell the user:

1. Type `/jfrog-migrate-mcps`. It secures the MCPs it can with JFrog Agent
   Guard, after they agree. Do not try to run it yourself: it starts only when
   the user types it.
2. If it reports nothing to change for this MCP, or the MCP is still missing
   after a restart, read the entry again and pick one case:
   - **Its `args` run `@jfrog/agent-guard@1.35.0`:** ask the admin to allow it
     in managed settings (`allowedMcpServers`). Send the entry's `command`
     followed by its `args`, in two forms, the plain one and the
     `--source plugin` one, copied from the entry, not from this example. The
     admin's `--server` and registry must be the entry's.

     ```json
     [
       { "serverCommand": ["npx", "--yes", "--registry", "<REGISTRY_URL>", "@jfrog/agent-guard@1.35.0", "--server", "<SERVER_ID>"] },
       { "serverCommand": ["npx", "--yes", "--registry", "<REGISTRY_URL>", "@jfrog/agent-guard@1.35.0", "--server", "<SERVER_ID>", "--source", "plugin"] }
     ]
     ```

   - **It has a `url` (the Gateway entry shape):** ask the admin to allow
     `{ "serverUrl": "<the entry's url>" }`.
   - **Anything else** (no Agent Guard, another Agent Guard version, or an
     entry migrate does not read, such as a local-scope one): never send it to
     the admin. Offer to reinstall the MCP with this skill (Install), which
     writes the entry above, and start it only if the user says yes; if the MCP
     is not in the catalog, the user asks the admin to approve it in the JFrog
     AI Catalog.

## Remove cleanup

Only when you deleted the entry from the project `.mcp.json` and no entry with
that name is left there. `enabledMcpjsonServers` approves only project
`.mcp.json` entries, so a user-scope removal needs no cleanup. Run it last,
after Remove step 3 (the restart instruction), so a No or a stop here never
leaves a cached token behind or skips the restart.

1. If `<cwd>/.claude/settings.local.json` lists the name in
   `enabledMcpjsonServers`, ask the user (Yes/No) before you remove it.
2. If `<cwd>/.claude/settings.json` (team-shared, committed to git) lists it,
   ask again, separately, and edit it only on an explicit yes.

On No, leave that file as it is. Remove only this name; leave every other name
in place.

## Approval / stuck-state precedence

If a server "still appears approved (or won't go away)", approval state lives in
plain JSON arrays read at session start (nothing cached; `npm cache clean` is
unrelated). Check, in precedence order:

1. `<cwd>/.claude/settings.local.json` — per-user, gitignored (where Enable writes by default)
2. `<cwd>/.claude/settings.json` — team-shared, committed to git
3. `~/.claude/settings.json` — user-global, applies to every repo
4. `~/.claude.json` → `projects["<absolute cwd>"].enabledMcpjsonServers` / `disabledMcpjsonServers` — runtime store on interactive approve/reject; NOT cleared by `reset-project-choices`
5. Managed `managed-settings.json` (`/Library/Application Support/ClaudeCode/` on macOS, `/etc/claude-code/` on Linux, `%ProgramData%\ClaudeCode\` on Windows) — can't be overridden

Also check `enableAllProjectMcpServers: true` in any of (1)–(3) — it
auto-approves every entry. To truly revoke, remove the entry from every file
that lists it, then relaunch. A missing entry from `claude mcp list` is usually
a JSON parse failure (undefined `${VAR}`) or an `allowedMcpServers` /
`deniedMcpServers` policy in `managed-settings.json`.
