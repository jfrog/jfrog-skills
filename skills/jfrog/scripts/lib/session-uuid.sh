# shellcheck shell=bash
# Session id generator for the browser login. Sourced by
# jfrog-login-register-session.sh and its tests.
#
# `uuidgen` ships with macOS but not with every Linux or WSL image (it comes
# from uuid-runtime), so try the sources a machine is likely to have, in order,
# and keep the first one that returns a well-formed UUID.

# generate_session_uuid [proc_file]
#   Prints a lowercase UUID on stdout and returns 0. When no source works, it
#   prints an error on stderr, nothing on stdout, and returns 1.
#   proc_file defaults to the Linux kernel's UUID file; tests pass another path
#   to hide it.
generate_session_uuid() {
  local proc_file="${1:-/proc/sys/kernel/random/uuid}"
  # In a variable: bash 3.2 (macOS) misparses some regex literals after =~.
  local uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  local source raw uuid
  for source in uuidgen proc node python3; do
    raw=""
    # Each source may be missing or broken: a failure only moves on to the next.
    case "$source" in
      uuidgen)
        if command -v uuidgen >/dev/null 2>&1; then
          raw="$(uuidgen 2>/dev/null)" || raw=""
        fi
        ;;
      proc)
        if [[ -r "$proc_file" ]]; then
          raw="$(<"$proc_file")" || raw=""
        fi
        ;;
      node)
        if command -v node >/dev/null 2>&1; then
          raw="$(node -e "process.stdout.write(require('crypto').randomUUID())" 2>/dev/null)" || raw=""
        fi
        ;;
      python3)
        if command -v python3 >/dev/null 2>&1; then
          # -I: isolated mode. Without it Python imports from the current
          # directory first, so a uuid.py in the user's workspace would run.
          raw="$(python3 -I -c 'import uuid; print(uuid.uuid4())' 2>/dev/null)" || raw=""
        fi
        ;;
    esac
    [[ -n "$raw" ]] || continue
    # Drop whitespace (including the CR Windows tools add) and lowercase:
    # the Access API and the verify code expect lowercase hex.
    uuid="$(printf '%s' "$raw" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    if [[ "$uuid" =~ $uuid_re ]]; then
      printf '%s\n' "$uuid"
      return 0
    fi
  done
  echo "ERROR: could not generate a session id: none of uuidgen, ${proc_file}, node or python3 returned a UUID." >&2
  echo "Install one of them (uuidgen comes from the uuid-runtime package on Debian and Ubuntu), then retry." >&2
  return 1
}
