# Poetry source step (Step 3 item 7)

`jf setup poetry` stores credentials under `http-basic.<repo-key>` and the
upload URL (without `/simple`) under `repositories.<repo-key>`; neither routes
installs. Poetry has no global default index, so installs keep using PyPI until
`pyproject.toml` declares the repo as a primary source. Read this file only for
a Poetry project. Item numbers below are the numbered items of SKILL.md Step 3.

Run the preflight **before `jf setup poetry` in item 4**, so no credential is
stored under `$REPO` for a source the user has not approved. Work from the
project root with the checked `$SID` and `$REPO`.

**Poetry install in progress (no confirm question).** When you run this skill
only to route a `poetry add|install|update|lock` the user asked for, the key is
the resolver's or the binding's, no key changes, and the preflight below
raises no question (no other source to remove or replace), that request is
the consent: skip the item 3 question, show the plan, and go on through the
source add and merge and back to the install in the same reply. Showing the
plan is not a stop. Any preflight question, key change or user-supplied key
still asks.

**Preflight (read-only: no source added or removed, no credential stored).**
Any stop below means: no `jf setup poetry`, no source added, no merge, and
Poetry is not reported as routed.

- **Poetry version.** `poetry source add --priority=primary` needs Poetry 1.5+
  or 2.x. On an older Poetry, stop and say it must be upgraded, so no
  credential is stored for a source that cannot be added.
- **Reserved name.** Poetry reserves the source name `pypi` and rejects a URL
  given under it. When `$REPO` is `pypi`, stop and say Poetry cannot be
  routed under that repo key name (renaming the source would break the
  credentials `jf setup poetry` files under the key).
- **Platform URL.** Poetry sends those credentials to the index URL, so an
  `http://` platform URL is refused (stop and report it). Derive the URL from
  the `jf` server, never typed or pasted:

  ```bash
  PLATFORM_URL="$(jf c show --format=json | jq -r --arg s "$SID" 'map(select(.serverId == $s))[0].url // empty')"
  [ -n "$PLATFORM_URL" ] || { echo "no platform URL for $SID" >&2; exit 1; }
  case "$PLATFORM_URL" in https://*) ;; *) echo "platform URL is not https: refusing" >&2; exit 1 ;; esac
  POETRY_INDEX_URL="${PLATFORM_URL%/}/artifactory/api/pypi/$REPO/simple/"
  ```

- **Same-named source.** A source already named `$REPO` is the project's own
  unless its URL equals `$POETRY_INDEX_URL` **and** its priority is already
  `primary`. A matching URL pattern on another server, or a matching URL
  with another priority (for example supplemental), is not proof this skill
  added it. Otherwise show its name, URL and priority and ask before
  replacing it; on no, stop. Only an exact match, a no-op, needs no question.
- **Explicit PyPI source.** A `[[tool.poetry.source]]` named `pypi`, or with
  a `pypi.org` URL, keeps its own priority, so a supplemental or explicit
  one is a public fallback. A source named `$REPO` is only ever replaced by
  the add (the same-named rule), never recorded for removal. For any other
  name, ask the user whether to remove it
  (`poetry source remove <name>`) or stop; on no, stop. If a dependency pins
  `source = "<name>"`, stop now: tell the user to migrate the pin first, so
  nothing is changed. Record the approval but do not remove anything yet.
- **Other sources.** Every source other than `$REPO` whose priority is not
  `explicit` can still serve an unpinned dependency: `primary`, a source with
  no `priority` key (Poetry treats it as primary), `supplemental`, and Poetry
  1.x `default` or `secondary`. That includes the source named for the previous binding key
  on a rebind (never assume this skill added it). For each, show its name, URL
  and priority and ask whether to remove it (`poetry source remove <name>`) or
  stop; on no, stop. If a dependency pins `source = "<name>"` to one you would
  remove, stop now: tell the user to migrate the pin first, so nothing is
  changed. Record the approvals; remove nothing yet. `$REPO` itself is never
  removed, so a same-key rerun keeps its source.

After `jf setup poetry` succeeds (item 5), in the same shell, add the source:

```bash
poetry source add --priority=primary "$REPO" "$POETRY_INDEX_URL"
```

Re-running `poetry source add` with the same name updates that source, so a
retry is safe. Only after the add succeeds, and before the step 6 merge:

- **Approved removals.** Remove each explicit PyPI or other source the
  user approved in the preflight (`poetry source remove <name>`). Never remove
  one unasked, and never `$REPO`. Until none remains, do not merge the
  binding and do not report Poetry as routed. Before the merge, check with
  `poetry source show "$REPO"` that the primary source named `$REPO` with
  `$POETRY_INDEX_URL` is still there; if not, stop and report Poetry as not
  routed.
- **Stale lockfile.** Changing sources makes `poetry.lock` stale, so a locked
  install fails until it is refreshed. When `poetry.lock` exists, run
  `poetry lock` (Poetry 2) or `poetry lock --no-update` (Poetry 1.x, where a
  bare `poetry lock` upgrades every dependency) and tell the user you did.
  If it fails, show stderr verbatim and say a locked install fails until it
  succeeds; the source is still routed, so the merge goes ahead.

Then run the step 6 merge. When the install-in-progress rule above skipped the
question, add what the preflight read in `repositories.pypi`: `--if-current
"$REPO"` when it held `$REPO`, `--if-absent` when it had no entry. The script
checks it under its lock and exits 3 without writing when another setup, such
as a pip or uv rebind, changed it since. On exit 3, show both keys and ask
which to keep.

- Name the source after the repo key (`jf setup poetry` files credentials under
  `http-basic.<repo-key>`).
- **No `jf poetry`.** Do not run `jf poetry ...` for this project: it replaces
  the sources with a URL without `/simple` and runs `poetry update`; use
  `poetry` directly.
- **Keyring.** `jf setup poetry` passes the token to Poetry, which stores it in
  the system keyring when one exists (not in `auth.toml`). If it shows or waits
  on a keyring prompt, stop and tell the user; never look for the token in
  `auth.toml`.
- Tell the user this edits `pyproject.toml`. Do not add a public source or
  `--priority=supplemental` PyPI entry; a primary source replaces PyPI, which
  stays reachable only through the Artifactory remote.
- Missing `poetry` binary → skip as not applicable (binary gate); never
  substitute `pip` and never claim the project now resolves from Artifactory.
- Non-zero exit of `jf setup poetry` → stop, show stderr verbatim, and report
  that Poetry is not yet routed.
- **Failed `poetry source add`.** Credentials are already stored under
  `http-basic.$REPO`. Show stderr verbatim, do not merge, and report Poetry as
  not routed. Do not leave this path until either a retry of the add (safe to
  repeat) succeeds or, when a same-named foreign source was approved for
  replacement, the credentials are removed with
  `poetry config --unset http-basic.$REPO`, because that source would otherwise
  keep using them. If the removal fails, tell the user not to run Poetry in the
  project and to revoke the token.
