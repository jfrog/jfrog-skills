# Harness: Kiro

Kiro-specific config for the `jfrog-mcp-management` skill (Kiro IDE and
`kiro-cli`). Read this together with [harness-common.md](harness-common.md)
(shared entry rules and success criterion). You reached this file because
Step A matched **Kiro**: your system prompt / system instructions identify
you as Kiro (Kiro IDE or `kiro-cli`). The environment script has no reliable
signal for Kiro, so do not wait for `tool=kiro`. Config, key, and env syntax are
identical on both surfaces — no need to tell them apart for this workflow.

## Config files

- **Kiro IDE only:** enable MCP support (`chat.mcp.enabled` setting) before
  writing `mcp.json` — `kiro-cli` does not need this setting.
- **Default scope: project.** `.kiro/settings/mcp.json` in the workspace root
  — shareable via git. Create if missing: `{ "mcpServers": {} }`.
- **User (global):** `~/.kiro/settings/mcp.json` (or `$KIRO_HOME/settings/mcp.json`
  if `KIRO_HOME` is set). Use ONLY if the user says "personal only" / "do not
  commit". Not always present — create if missing: `{ "mcpServers": {} }`.
  Kiro merges both automatically at startup, workspace taking precedence on
  conflicts.
- Do not ask which scope unless the user brings it up.

## Top-level key

`mcpServers`

## Value reference (env / secrets)

`${VAR_NAME}`, resolved from the shell that launched Kiro. For `Bearer`
headers: `"Bearer ${TOKEN}"`. The user must export the variable in the
launching shell (see [persisting-env-vars.md](persisting-env-vars.md)); values
are picked up on next launch. Never write a raw secret — always `${VAR}`.

Kiro also gates env var expansion: an unapproved `${VAR_NAME}` triggers a
one-time approval popup (setting **Mcp Approved Env Vars**) before the value
is substituted. If a server starts with the value missing, tell the user to
approve it there.

## Full entry shape

The Agent Guard entry. Copy it exactly; fill in the `<...>` values, and add one
`env` line for each required input, written as "Value reference" above says
(including any `Bearer ` prefix).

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
        "@jfrog/agent-guard",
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

## Enable

Every entry not marked `"disabled": true` runs automatically — writing the
entry is enough, there is no separate approval step. To disable without
deleting, set `"disabled": true` on that server's entry.

## Restart

Editing `mcp.json` needs no restart — both surfaces hot-reload it on save and
reconnect affected servers automatically. But a **newly exported env var**
needs Kiro relaunched: it only reads the shell environment at launch, so a
var exported after Kiro is already running won't resolve until you relaunch.

## List installed

- **`kiro-cli`:** `kiro-cli mcp list workspace` / `kiro-cli mcp list global` for
  live status per scope (`kiro-cli mcp list` alone lists the merged/default
  view). `kiro-cli mcp status --name <name>` for one server.
- **Kiro IDE:** tell the user to type `/mcp` in the chat for live server +
  tool status — do not invoke it as a tool yourself.
- For JFrog metadata on either surface, read `mcpServers` directly from
  `.kiro/settings/mcp.json` (project) and `~/.kiro/settings/mcp.json` (user,
  or `$KIRO_HOME/settings/mcp.json` if `KIRO_HOME` is set).

## Verify

If you can already see or call at least one upstream tool from this
server, skip this check. Otherwise:

- **`kiro-cli`:** `kiro-cli mcp status --name <name>` for connection status,
  then confirm tools via `/mcp` in the same chat session (lists each active
  server's tools).
- **Kiro IDE:** tell the user to type `/mcp` in the chat — it lists each
  active server's tools. Do not invoke it as a tool yourself.

Success: `/mcp` lists at least one upstream tool for the server. Connected/active
status alone is not success.

Empty tool list: not success, not a diagnosis — follow
[Connected but 0 tools](key-rules-and-troubleshooting.md#connected-but-0-tools).
Do not invent another debug path until that section is finished.
