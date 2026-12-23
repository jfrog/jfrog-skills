#!/usr/bin/env bash
# jfrog-login-save-credentials.sh — Complete web login by retrieving token and saving credentials
#
# Retrieves the one-time access token from a completed web login session,
# derives a server ID, saves the configuration via jf config, and verifies.
# Bootstrap token exchange uses `jf api --url` (before any server exists in
# `jf config`); verification uses `jf api` with --server-id.
#
# Leaves the current default `jf` server unchanged. Subsequent calls should
# pass `--server-id=<id>` explicitly (the SKILL.md "Server selection rules"
# require this anyway).
#
# IMPORTANT: The token endpoint is one-time-use. If this script fails after
# consuming the token (e.g. jf config write blocked by sandbox), the session
# is burned and login must restart from register-session.
#
# Usage:
#   bash jfrog-login-save-credentials.sh <platform-url> <session-uuid>
#
# Arguments:
#   platform-url  — Full JFrog Platform URL (e.g. https://mycompany.jfrog.io)
#   session-uuid  — Session UUID from jfrog-login-register-session.sh output
#
# Output (stdout):
#   SERVER_ID=<derived-server-id>
#   Followed by the Artifactory version JSON on success.
#
# Exit codes:
#   0 — Login succeeded, credentials saved and verified
#   1 — Missing arguments or prerequisites
#   2 — Token retrieval failed (user may not have completed browser login)
#   3 — Empty token in response
#   4 — jf config save or verification failed

set -euo pipefail

# Parameter expansion so a stripped PATH (tests) still resolves this file.
_this="${BASH_SOURCE[0]}"
SCRIPT_DIR="${_this%/*}"
[[ "$SCRIPT_DIR" == "$_this" ]] && SCRIPT_DIR="."
unset _this

JFROG_PLATFORM_URL="${1:-}"
SESSION_UUID="${2:-}"

if [[ -z "$JFROG_PLATFORM_URL" || -z "$SESSION_UUID" ]]; then
  echo "Usage: bash $0 <platform-url> <session-uuid>" >&2
  exit 1
fi

# The session UUID goes into the token path: accept only a canonical UUID.
if [[ ! "$SESSION_UUID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "ERROR: session UUID is not a valid UUID." >&2
  exit 1
fi

JFROG_PLATFORM_URL="${JFROG_PLATFORM_URL%/}"

for cmd in jq jf; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "ERROR: ${cmd} is not installed" >&2
    exit 1
  fi
done

# shellcheck source=lib/jf-api-http-status.sh
. "$SCRIPT_DIR/lib/jf-api-http-status.sh"

# Derive server ID from URL
# SaaS:        https://mycompany.jfrog.io  → mycompany
# Self-hosted:  https://artifactory.internal.corp → artifactory-internal-corp
JFROG_HOST=$(echo "$JFROG_PLATFORM_URL" | \
  sed 's|^[a-z]*://||' | sed 's|\.jfrog\.io.*||' | sed 's|[./]|-|g')

# The collision guard below runs in Node. Without Node, run the same check
# here with jq, before the one-time token is fetched: compare the existing
# entry's URL with this one, normalized as jfrog-check-server-collision.mjs
# does (no trailing /, /artifactory or /ui; https:// when no scheme). No entry,
# an entry without a URL, or the same server goes on, so a same-server refresh
# still works; a different server stops with the Node path's exit 4.
# Unlike the Node path, an unreadable list stops too (exit 1): with no servers
# jf prints `[]`, so a failed read is never a first login.
# `jf config show --format` needs jf 2.104.0, while this skill supports jf from
# 2.100.0. On an older jf the check cannot run, so warn and go on as master
# did; an unknown version is treated as new enough.
JF_TOO_OLD_FOR_GUARD=0
if ! command -v node &>/dev/null; then
  JF_VERSION_LINE=$(jf --version 2>/dev/null || true)
  JF_GUARD_VERSION_RE='([0-9]+)\.([0-9]+)\.[0-9]+'
  if [[ "$JF_VERSION_LINE" =~ $JF_GUARD_VERSION_RE ]]; then
    jf_major=$((10#${BASH_REMATCH[1]})) jf_minor=$((10#${BASH_REMATCH[2]}))
    if ((jf_major < 2 || (jf_major == 2 && jf_minor < 104))); then
      JF_TOO_OLD_FOR_GUARD=1
    fi
  fi
fi
if ! command -v node &>/dev/null && ((JF_TOO_OLD_FOR_GUARD)); then
  echo "WARNING: without Node.js and with ${JF_VERSION_LINE} (older than 2.104.0), the server-ID collision check is skipped." >&2
elif ! command -v node &>/dev/null; then
  SERVERS_JSON=$(jf config show --format=json 2>/dev/null) || SERVERS_JSON=""
  # Every answer starts with "ok:", followed by the other server's URL or by
  # nothing. A failed read gives jq no input and so no "ok:"; that check works
  # on jq 1.6 too, where -e still exits 0 on empty input.
  GUARD=$(jq -r --arg id "$JFROG_HOST" --arg url "$JFROG_PLATFORM_URL" '
      def norm: sub("/+$"; "")
        | until((endswith("/artifactory") or endswith("/ui")) | not;
            if endswith("/artifactory") then .[:-12] else .[:-3] end)
        | if test("^https?://") then . else "https://" + . end;
      def entry_url:
        if (.url | type) == "string" and .url != "" then .url
        elif (.artifactoryUrl | type) == "string" and .artifactoryUrl != "" then .artifactoryUrl
        else "" end;
      if type != "array" then error("not a list") else
        ([.[] | select(type == "object" and .serverId == $id)] | first) as $e
        | "ok:" + (if $e == null then "" else ($e | entry_url) as $u
          | if $u == "" or ($u | norm) == ($url | norm) then "" else ($u | norm) end
          end)
      end' <<<"$SERVERS_JSON" 2>/dev/null) || GUARD=""
  if [[ "$GUARD" != ok:* ]]; then
    echo "ERROR: could not read the jf server list ('jf config show --format=json' failed; ${JF_VERSION_LINE:-unknown jf version})." >&2
    echo "Without Node.js this script cannot otherwise check whether '${JFROG_HOST}' is safe to replace." >&2
    echo "Nothing was changed and the login token was not used. Fix the jf config, or install Node.js 18+, then rerun." >&2
    exit 1
  fi
  EXISTING_URL="${GUARD#ok:}"
  if [[ -n "$EXISTING_URL" ]]; then
    echo "ERROR: jf server '${JFROG_HOST}' already points at ${EXISTING_URL} — refusing to overwrite it." >&2
    echo "Nothing was changed and the login token was not used." >&2
    exit 4
  fi
fi

# Retrieve the one-time token (stdout = JSON body; stderr = jf status lines)
# The body carries the access token: keep it in a private (0700) mktemp dir
# with owner-only files, never at a predictable path in a shared /tmp.
# umask stays 077 for the rest of the run (jf config writes are private too).
umask 077
WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/jf-login.XXXXXX")
trap 'rm -rf "$WORK_DIR"' EXIT
RESP_FILE="$WORK_DIR/resp.json"
STDERR_FILE="$WORK_DIR/err.txt"

: >"$STDERR_FILE"
set +e
# Flags before the path — jf api 2.120+ rejects `jf api <path> --url …`.
jf api --url "$JFROG_PLATFORM_URL" \
  "/access/api/v2/authentication/jfrog_client_login/token/${SESSION_UUID}" \
  >"$RESP_FILE" 2>"$STDERR_FILE"
api_exit=$?
set -e

HTTP_CODE=$(jf_api_http_status "$STDERR_FILE")
if [[ "$HTTP_CODE" == "0" ]]; then
  HTTP_CODE=$(jf_api_http_status "$RESP_FILE")
fi

if (( api_exit != 0 )); then
  echo "ERROR: Token retrieval failed (HTTP ${HTTP_CODE}, exit ${api_exit})." >&2
  if [[ "$HTTP_CODE" == "400" ]]; then
    echo "The user may not have completed the browser login yet." >&2
  fi
  exit 2
fi

ACCESS_TOKEN=$(grep -v '\[Info\]' "$RESP_FILE" | jq -r '.access_token // empty')

if [[ -z "$ACCESS_TOKEN" ]]; then
  echo "ERROR: Response contained no access token. Login must restart from step 1." >&2
  exit 3
fi

# A derived server ID drops the scheme, port and path, so it can collide
# with an unrelated server already configured under the same name — the
# remove/add below would delete that entry's credentials silently. Kept in
# Node (not bash) per repo convention; see jfrog-check-server-collision.mjs.
if ! EXISTING_URL=$(node "${SCRIPT_DIR}/jfrog-check-server-collision.mjs" "$JFROG_HOST" "$JFROG_PLATFORM_URL"); then
  if [[ -n "$EXISTING_URL" ]]; then
    echo "ERROR: jf server '${JFROG_HOST}' already points at ${EXISTING_URL} — refusing to overwrite it." >&2
    exit 4
  fi
fi

# Save credentials to jf config (writes to ~/.jfrog/, needs unrestricted filesystem)
jf config remove "$JFROG_HOST" --quiet 2>/dev/null || true

# Token goes over stdin (printf is a builtin), never argv — argv is visible
# to other local users in process listings.
if ! printf '%s' "$ACCESS_TOKEN" | jf config add "$JFROG_HOST" \
  --url="$JFROG_PLATFORM_URL" \
  --access-token-stdin \
  --interactive=false 2>"$WORK_DIR/config-add-err.txt"; then
  echo "ERROR: Failed to save credentials with jf config add." >&2
  echo "One possible cause is sandbox restrictions on ~/.jfrog/ writes; jf reported:" >&2
  # The token went in via stdin, so jf's stderr does not contain it.
  cat "$WORK_DIR/config-add-err.txt" >&2
  exit 4
fi

echo "SERVER_ID=${JFROG_HOST}"

echo "--- Verifying authentication ---"
if ! jf api --server-id="$JFROG_HOST" /artifactory/api/system/version; then
  echo "ERROR: Authentication verification failed. Token may not have saved correctly." >&2
  exit 4
fi

echo
echo "NEXT (mandatory): ask the user whether to make '${JFROG_HOST}' the default jf server."
echo "  - If yes: run 'jf config use ${JFROG_HOST}'"
echo "  - If no:  pass '--server-id=${JFROG_HOST}' on every subsequent jf call"
echo "Do not start any other JFrog operation against this server until this question is asked and answered."
