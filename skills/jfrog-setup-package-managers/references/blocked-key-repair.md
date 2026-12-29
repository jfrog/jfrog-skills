# Blocked global repo key — repair

Read this before acting when the session policy says `<type> is BLOCKED —
not routed`. SKILL.md [Broken global repo key](../SKILL.md#broken-global-repo-key-blocked)
sends you here. Its hard rules still apply: never pick a repo yourself, never
hand-edit `agents-conf.json`, never switch servers yourself.

## Broken global repo key (BLOCKED)

When the session policy says `<type> is BLOCKED — not routed` with cause
`not-found` or `package-type-mismatch`, the key in `~/.jfrog/agents-conf.json`
is wrong for every project. Fix it there, not only in this workspace:

1. List virtual repos of that package type (the browse call in SKILL.md Step 2) and ask via
   AskQuestion which one to use (repo key, or `abort`). Never pick one
   yourself. For `not-found`, also offer `other server`: a server other than
   the one on the **Checked on** line, so label it `other server (not <id>)`,
   or just `other server` when an older policy lacks that line.
   `other server` → [Key on another server](#key-on-another-server).
2. In one shell, load that answer through the quoted heredoc, keep only the
   key the checker prints, and run `set-repo` with that key. Stop if the
   checker fails or `configure.mjs` is missing or unsafe:

   ```bash
   raw="$(cat <<'JFKEY'
   <text exactly as given>
   JFKEY
   )"
   REPO="$(bash <skill_path>/scripts/check-repo-key.sh --repo "$raw")" || exit $?
   CONFIGURE="$(find "$HOME/.claude/plugins" "$HOME/.cursor/plugins" "$HOME/.codex" "$HOME/.copilot" \
     -type f -path '*/modules/package-resolution/scripts/configure.mjs' \
     -exec ls -t {} + 2>/dev/null | head -n 1)"
   case "$CONFIGURE" in
     "" | *[!A-Za-z0-9._/-]* | "$PWD"/*) echo "unsafe or missing configure.mjs: [$CONFIGURE]" >&2; exit 1 ;;
     *) node "$CONFIGURE" set-repo --type <type> --repo "$REPO" ;;
   esac
   ```

3. Exit `0` → SKILL.md Step 4 (load the routing policy), then Step 3 if the package
   manager still has no config. Non-zero → show stderr verbatim and stop. It
   refuses when the current key works, when the new key is not a virtual repo
   of that package type, when package resolution is off, or when the current
   key could not be checked (400: see below; 401/403, server error,
   unreachable: fix `jf` instead). If the file changed during the check, run the command again.
   Never hand-edit `agents-conf.json`.

Cause `http-400` ("not found or not accepted by this server"): some servers
answer 400 for a missing repo, and `set-repo` keeps the key. Ask whether the
keys live on another server → [Key on another server](#key-on-another-server).
Otherwise show the BLOCKED line verbatim: only an admin can change that key.

Other causes (401/403, 5xx, unreachable): fix `jf` login or connectivity; the
key stays.

## Key on another server

The global keys carry no server; APR checks them on the default `jf` server.
First note the current default, `<SID>`: the **Checked on** server, or, when
the notice has no **Checked on** line (older hooks), the server marked
default in `jf config show` (read-only), run before you ask. Tell the user to run
`jf config use <server-id>` themselves (never run it or switch servers
yourself), then SKILL.md Step 4. The key stays unchanged. If Step 4 still shows
BLOCKED or cannot run, give that noted `<SID>` so the user can switch back.
