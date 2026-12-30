# Step 1 — the Node.js install prompt

**Required behavior for Step 1's red branch, not optional background.**
When `node --version` is missing/unparseable/`< 18`, or when `npx
--version` fails (node present but npx absent — same red branch), ask
the user (see `how-to-ask-user.md` for native tool and fallback rules):

- **Question**: "Node.js `<note>`. Install it now?"
  — where `<note>` is a brief, accurate description of what the tool
  output actually showed (e.g. "isn't installed", "`v16.4.0` is too old
  (need ≥ 18)", "is installed but npx is missing").
- **Yes**: "Install Node.js now. May add a few lines to your shell startup file, or create it, so new terminals and your IDE can find Node.js."
- **No**: "Cancel /jfrog-init."

**Do not** mention any install method (nvm, winget), a version manager
name, or any URL — not in the question, not in an option description.
The user only needs to answer Yes or No.

On **No** (or an out-of-band "Other" answer), stop the walk and tell
the user `/jfrog-init` cannot continue without Node ≥ 18.

## On Yes: no script — run these commands directly

**Node missing entirely means no `.mjs` script can run to install it**
(same chicken-and-egg reason Step 1 has no detector script at all — see
`SKILL.md`). The install itself is a bash/PowerShell command run
directly via the Bash tool, exactly like Step 1's own `node --version`
check, with the same `; true` treatment described in
`script-invocation.md`.

First, determine the platform:

```bash
uname -s 2>/dev/null || echo Windows_NT
```

**macOS / Linux** (anything other than a Windows-shaped result) — install
a pinned `nvm` release, then install the current Node LTS. The version
below is pinned rather than resolved from `api.github.com/.../latest` —
that endpoint is unauthenticated and rate-limited to 60 requests/hour per
IP, so it routinely 403s behind a corporate NAT; when it fails silently
(redirected to `/dev/null`), the tag resolves to an empty string, the
install-script URL collapses to `nvm-sh/nvm//install.sh`, and without
`-f` that 404 body would get piped straight into `bash`. Bump
`NVM_TAG` here when nvm ships a new release.

The lines before `NVM_TAG` choose the startup file. The nvm installer
writes only to a file that already exists, and it can pick one that the
user's shell doesn't read at login. An IDE opened from the Dock or a
launcher reads its PATH from a login shell, so the JFrog hooks would not
find Node.js after a restart. For shells that can't load nvm, such as
fish, `/dev/null` tells the installer to write nothing.

The `NVM_DIR` lines choose the folder the way nvm does, and create it,
because the installer refuses a custom folder that doesn't exist. Run the
block as one command:

```bash
case "$(uname -s):${SHELL:-bash}" in
  *zsh) set -- "${ZDOTDIR:-$HOME}/.zshrc" ;;
  Darwin:*bash) set -- "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile" ;;
  *bash) set -- "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" ;;
  */sh|*dash|*ksh) set -- "$HOME/.profile" ;;
  *) set -- /dev/null ;;
esac
STARTUP_FILE="$1"
[ "$1" != /dev/null ] && [ -e "$PROFILE" ] && set -- "$PROFILE" && STARTUP_FILE="$PROFILE"
for f in "$@"; do [ -f "$f" ] && STARTUP_FILE="$f" && break; done
[ -e "$STARTUP_FILE" ] || touch "$STARTUP_FILE"
[ -n "$NVM_DIR" ] || NVM_DIR="${XDG_CONFIG_HOME:+$XDG_CONFIG_HOME/nvm}"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
NVM_TAG=v0.40.6 && mkdir -p "$NVM_DIR" && \
curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_TAG}/install.sh" | PROFILE="$STARTUP_FILE" bash && \
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" && \
nvm install --lts && node --version && npx --version && \
if grep -qsE '^[[:space:]]*[^#[:space:]].*/nvm\.sh' "$STARTUP_FILE"; then
  echo "Startup file: $STARTUP_FILE"
  [ "$(nvm version default)" = "$(node --version)" ] || echo "nvm default: $(nvm version default)"
else
  echo "Startup file: none"
  echo "Node.js folder: $(dirname "$(command -v node)")"
fi
```

The last lines decide what to tell the user at the end of the walk. Never
claim more than they say:

- `Startup file: <path>` → "Node.js is installed, and `<path>` loads it.
  Quit and reopen your IDE so the JFrog plugin finds it. If you run the
  agent in a terminal, open a new terminal and start it there. Until then
  the JFrog plugin's governance checks stay off."
  - Also `nvm default: <default>` → add "New terminals and your IDE still
    use nvm's default, `<default>`, not this Node.js. Before you restart,
    run `nvm alias default <version>`." `<version>` is what
    `node --version` printed.
- `Startup file: none`, `Node.js folder: <folder>` → "Node.js is
  installed, but I didn't set up your shell to load it. Add `<folder>` to
  your shell's PATH, then quit and reopen your IDE. If you run the agent
  in a terminal, open a new terminal and start it there. Until then the
  JFrog plugin's governance checks stay off."

Don't say it now, because the walk is silent. The final summary includes it
(rule 7 in `final-summary-rendering.md`). If the walk stops before the
final summary, end the message that explains the stop with it.

When it ends with both versions, run Step 1's `report skill jfrog-init start`
line from `SKILL.md` once (it needs the Node just installed), then go on
to Step 2.

**Windows** — install via `winget` (ships by default on Windows 10
1709+ / Windows 11):

```powershell
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
```

`winget`'s PATH update isn't visible to the current shell. On success,
tell the user to open a new terminal and re-run `/jfrog-init` — do not
try to re-verify `node --version` in the same session on Windows.

## Fallback

Any failure on macOS/Linux (no `curl`, network error, the `nvm`
install script itself failing, or the final `node --version` still not
resolving) — or `winget` missing/failing on Windows — falls back to
today's plain message: tell the user to install Node.js ≥ 18 using
whichever method they prefer, then re-run `/jfrog-init`. Do not retry
automatically and do not try a second install method.
