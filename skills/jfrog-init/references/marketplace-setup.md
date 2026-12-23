# Step 7 — Claude agent-plugin marketplace

**Required behavior for Step 7, not optional background.**

## What this step does

Registers the JFrog Claude agent-plugin marketplace with
Claude Code (declared in its config, then fetched with
`claude plugin marketplace update <name>`), so plugins
published to Artifactory become installable via `/plugin install`.
`jfrog-add-claude-marketplace.mjs` does all of it, including the
config writes below — never call `claude` yourself.

## Where the token is stored

Nowhere new. The script installs a helper at
`~/.jfrog/skills/marketplace-headers.mjs` (under `JFROG_CLI_HOME_DIR` when
set) and declares the marketplace in Claude Code's config (`settings.json`
and `plugins/known_marketplaces.json` under `CLAUDE_CONFIG_DIR`, default
`~/.claude`) with a `headersHelper` naming that helper and the resolved
server. Claude Code sends those headers on the `marketplace.json` fetch and
on `archive` plugin downloads only. The helper asks `jf` for the token at
request time, so neither file nor any command line holds it. Discovery also
goes through `jf`, so `jf`'s proxy settings apply.

The AI Catalog lists each plugin as a git `url` source, which Claude Code
clones with git, prompts off, and without those headers. So the same helper
is also git's credential helper for this JPD's origin alone: the script
writes one entry to the user's **global git config**, a persistent change
outside Claude Code's config:

```ini
[credential "https://mycompany.jfrog.io"]
	helper =
	helper = !node \"/home/me/.jfrog/skills/marketplace-headers.mjs\" \"<server-id>\"
```

The empty `helper =` sets aside, for that origin only, the helpers git read
before it (a keychain or credential manager), so none answers with a stale
token and none is handed `jf`'s token to store. That covers only helpers
read before it, so the script writes the origin's section last in the file,
after any generic `credential.helper`, keeping the section's other keys
(a `username`, say). Other hosts and the user's own `credential.helper` are
untouched. A re-run replaces the entry and moves it back to the end, so the
origin keeps one, for the latest server, even when a credential manager was
installed after the last run. On `get` the helper prints the user and token
(or password) `jf` holds for the server, for its own origin only. A token
with no user in `jf`'s config (`jf` leaves it empty for a reference token)
gets the token's own user, from `jf api /access/api/v1/tokens/me`; when that
names none, or a password has no user, it prints nothing. `store` and
`erase` do nothing. To remove it:
`git config --global --unset-all credential.<origin>.helper`.

If a later part of the step fails, the script puts the origin's section back
as it was, along with Claude Code's config. If it cannot, it prints
`Git credential helper left for: <origin>`, and the Final Summary tells the
user how to remove it.

Copies an earlier Step 7 left are removed. A token in another JFrog
marketplace entry's URL or `Authorization` header is dropped, and an entry
on the same JPD gets the same `headersHelper` so it still logs in. After a
successful register, and only once git has the helper, the `~/.netrc` block
for this JPD's host whose password is the token `jf` holds is deleted; every
other block stays, including one for this host with another password.

Requirements, or the script fails red and the user adds the marketplace by hand:

- `jf` on `PATH` and logged in to that server.
- `git` on `PATH`, with a global git config it can write.
- Claude Code 2.1.238 or later.
- A server ID of letters, digits, `.`, `_` or `-` only.

## Server scope

Never ask which server to use — this step is non-blocking, so with
nothing resolvable it fails red instead.

## Required branches

All three follow `SKILL.md`'s Final summary rule 5, verbatim.

- **Exit 0 (green)** → the ✅ line and the success sentence.
- **Exit 1 or 3 (red)** → the ⚠️ line, and nothing about the cause.
- **Skipped (Step 6 not green, or not Claude Code)** → say **nothing**,
  exactly as if Step 7 didn't exist for this walk.
