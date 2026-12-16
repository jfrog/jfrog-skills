# Harness: Fallback — harness not listed

Config for the `jfrog-mcp-management` skill on an agent that has no harness
file of its own. Read this together with [harness-common.md](harness-common.md)
(shared entry rules and success criterion). You reached this file because no
row of the harness-common.md detection table matched.

No harness file exists for this agent. Do NOT reuse another harness's path, key,
or reference syntax. Instead:

1. Find, from the harness's own documentation, its MCP config file location, the
   top-level key of its servers map, and how it references env/secret values.
2. Write the Full entry shape below under that key, with that syntax.
3. Enable, restart, and verify per that harness's own mechanism; confirm ≥1 tool
   before reporting success.

If you cannot determine the config location, ASK the user — writing to the wrong
file is worse than asking.

## Full entry shape

Copy it exactly; fill in the `<...>` values, and add one `env` line for each
required input. `<TOP_LEVEL_KEY>` and the value reference (including any
`Bearer ` prefix) come from the harness's own documentation (step 1).

```json
{
  "<TOP_LEVEL_KEY>": {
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
        "<ENV_VAR_OR_HEADER_NAME>": "<value reference in the harness's syntax>"
      }
    }
  }
}
```
