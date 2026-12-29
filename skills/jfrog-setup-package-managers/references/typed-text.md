# Typed text and project keys

Read this before any value that is not read by `jq` or `jf c show` goes into a
`jf setup` command: a user-typed key, a project key, or a table key the cache
lacks (SKILL.md Step 3.4). Hard rule, also in SKILL.md: typed text never goes
into `raw="…"`, `'…'` or any other command. A quote inside it closes the string
early and the shell runs the rest before the checker.

## Quoted heredoc

Typed text goes in only through a quoted heredoc. The shell expands nothing
inside it:

```bash
raw="$(cat <<'JFKEY'
<text exactly as given>
JFKEY
)"
```

The text must be one line and must not be `JFKEY`; otherwise stop and ask.
Then run `scripts/check-repo-key.sh --repo "$raw"` as in Step 3.4 and pass the
key it prints.

## Project key

Load `project_raw` the same way, add
`PROJECT="$(bash <skill_path>/scripts/check-repo-key.sh --project "$project_raw")"`
to the `if` in Step 3.4, and pass `--project "$PROJECT"`.
