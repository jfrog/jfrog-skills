# Harness: Copilot

Copilot-specific config for the `jfrog-mcp-management` skill. Read this together
with [harness-common.md](harness-common.md) (shared entry rules and success
criterion). You reached this file because the harness is the VS Code Copilot
harness or the Copilot CLI (`COPILOT_AGENT_SESSION_ID` / `COPILOT_CLI` /
`COPILOT_AGENT=1`). Both read the same files.

## Config files

`$COPILOT_HOME` is `~/.copilot` unless the variable is set.

- **Default scope: user.** `$COPILOT_HOME/mcp-config.json`. Create if missing:
  `{ "mcpServers": {} }`.
- **Project:** `.github/mcp.json` in the workspace root (create `.github` if
  missing). Use ONLY if the user says "for this project" / "commit" / "share
  with the team". Never write the workspace `.mcp.json`: Claude Code reads it
  too, and its allowlist blocks an unpinned entry. If `.mcp.json` already has
  an entry with this name, don't write: Copilot runs the `.mcp.json` entry
  instead. Tell the user that, and change nothing in `.mcp.json`.
- Do not ask which scope unless the user brings it up.

## Top-level key

`mcpServers`

## Value reference (env / secrets)

Plain `${VAR_NAME}`, resolved from the environment Copilot started in. For
`Bearer` headers: `"Bearer ${TOKEN}"`. The user must export the variable (see
[persisting-env-vars.md](persisting-env-vars.md)); values are picked up on next
launch, and VS Code opened from the Dock or Start menu only after it is fully
quit and reopened. Never write a raw secret. Copilot does not support
`${input:...}` or `envFile`.

## Full entry shape

The Agent Guard entry, with no version on `@jfrog/agent-guard`. Copy it
exactly; fill in the `<...>` values, and add one `env` line for each required
input, written as "Value reference" above says (including any `Bearer ` prefix).

```json
{
  "mcpServers": {
    "<spec.packageName>": {
      "type": "stdio",
      "command": "npx",
      "args": ["--yes", "--registry", "<REGISTRY_URL>", "@jfrog/agent-guard", "--server", "<SERVER_ID>"],
      "env": {
        "_JF_ARGS": "project=<JFROG_PROJECT_KEY>&mcp=<spec.packageName>",
        "<ENV_VAR_OR_HEADER_NAME>": "${<ENV_VAR_OR_HEADER_NAME>}"
      }
    }
  }
}
```

## Enable

Nothing to approve per server. In a folder Copilot does not trust yet, the user
accepts the trust prompt.

## Restart

Copilot CLI: exit and run `copilot` again. VS Code: start a new chat session;
after a new environment variable, fully quit and reopen VS Code.

## List installed

`/mcp show` in Copilot CLI for status. For JFrog metadata, read `mcpServers`
from `$COPILOT_HOME/mcp-config.json` (user), and `.github/mcp.json` and
`.mcp.json` (project).

## Verify

If you can already see or call at least one upstream tool from this
server, skip this check. Otherwise, after Restart, run `/mcp show` in Copilot
CLI; in VS Code ask the user to check the chat's tools picker. Do not ask for a
tool count.

Success: at least one upstream tool from this server is available to you.

Empty tool list: not success, not a diagnosis — follow
[Connected but 0 tools](key-rules-and-troubleshooting.md#connected-but-0-tools).
Do not invent another debug path until that section is finished.

## Blocked by managed settings

If an MCP is missing from the session, check first that the file is valid JSON
and that every `${VAR}` in the entry is set. Otherwise an admin policy
(`allowedMcpServers`) may block it. Do not decide why it is blocked. Read the
entry again and pick one case:

- **Its `args` run `@jfrog/agent-guard` (no version):** ask the admin to allow it in the
  managed settings (`allowedMcpServers`). Send the entry's `command` followed by
  its `args`, in two forms, the plain one and the `--source plugin` one, copied
  from the entry, not from this example. The admin's `--server` and registry
  must be the entry's.

  ```json
  [
    { "serverCommand": ["npx", "--yes", "--registry", "<REGISTRY_URL>", "@jfrog/agent-guard", "--server", "<SERVER_ID>"] },
    { "serverCommand": ["npx", "--yes", "--registry", "<REGISTRY_URL>", "@jfrog/agent-guard", "--server", "<SERVER_ID>", "--source", "plugin"] }
  ]
  ```

- **Anything else** (no Agent Guard, or a pinned one copied from Claude Code):
  never send it to the admin. Offer to reinstall the MCP with this skill
  (Install), which writes the entry above, and start it only if the user says
  yes; if the MCP is not in the catalog, the user asks the admin to approve it
  in the JFrog AI Catalog. If the blocked entry is in `.mcp.json`, don't offer
  that: a reinstall goes to the user file, and the project entry still wins.
  Tell the user Copilot runs that project entry and this allowlist blocks it,
  and that Claude Code reads the same file with its own pinned Agent Guard, so
  replacing the entry changes what Claude Code runs. Change nothing; the user
  decides.
