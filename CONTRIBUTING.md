# Contributing to JFrog Skills

Guidelines for agents and humans contributing to this repository.

## Skill Naming Convention

All skill names must have a `jfrog-` prefix and be named by the **functionality they solve**, not by the JFrog service that implements it.

- Good: `jfrog-artifact-operations`, `jfrog-security-scanning`, `jfrog-build-operations`
- Bad: `artifactory`, `xray`, `access`, `pipelines` (service names)
- Bad: `artifact-operations` (missing `jfrog-` prefix)

The name should describe what the user is trying to do, not which backend service handles it.

## Command Naming Convention

Any command or script added to this repository must start with `jfrog` (e.g., `jfrog-validate-skill`, `jfrog-run-tests`). This ensures clear namespacing and avoids collisions with other tools.

## Directory Structure

All skills live directly under `skills/<name>/` -- flat structure, never nested into subdirectories like `skills/base/` or `skills/workflows/`. Layering (base vs workflow) is expressed through SKILL.md metadata and prerequisites, not through directory hierarchy.

## Skill selection eval

`tests/skill-selection/` holds three kinds of file:

| File | Rows | Minimum |
|---|---|---|
| `<skill>.jsonl` | prompts that should pick `jfrog:<skill>` | 8 per skill |
| `<skill>.near-miss.jsonl` | prompts that share words with the skill but are not JFrog tasks (for example "explain what an MCP is") | 3 per skill |
| `_negatives.jsonl` | general prompts no JFrog skill should touch | 10 |

Near-miss and general negative rows use `expected_output.tool_invocations`
of exactly `[{"name":"Skill","absent":true}]`: the eval runner (a later
ticket) scores them as failed when any `jfrog:*` Skill fires, not only the
skill they sit under. Claude's built-in skills (for example `claude-api`) are
ignored: the eval reports when one fires but does not score it. Near-miss rows carry `metadata.near_skill` (the file's skill) and,
when they also sit close to another skill, `metadata.also_near` (a list of
skill names). Any other file name in the folder, or a file whose skill is
gone or not model-invocable, fails the test. So does a repeated `example_id`
or `input` across files.

Every row carries `metadata.kind` and `metadata.expected_skill`:
`"positive"` and the file's skill name in `<skill>.jsonl`, `"near_miss"` and
`null` in `<skill>.near-miss.jsonl`, `"negative"` and `null` in
`_negatives.jsonl`. The eval uses `kind` to split scores by row type.

A team that adds or changes a skill adds its own selection rows. A skill
that sets `disable-model-invocation: true` is skipped; none does today.
`make test-contracts` fails if a selectable skill is missing a file or is
short.

Each positive row is one JSONL object: `example_id`, `input`, and
`expected_output.tool_invocations` of
`{"name":"Skill","args":{"skill":"jfrog:<skill>"}}`.
Put only `skill` inside `args`. When Claude calls the Skill tool it can also
send its own free-text `args` value; never copy that into the expectation.

Rows with an or-group also carry `metadata.or_group` (the same skills,
without the `jfrog:` prefix, in the same order) and `metadata.or_group_reason`
(the measured run that showed the confusion).

A nested list is an or-group (any one Skill in it matches). Add one only
after a measured first-Skill confusion, and keep the primary skill first.

A positive row may set `metadata.keyword_free: true` (a boolean, positives
only). A keyword-free row states the need without the words that make
selection easy: its `input` names no product (`JFrog`, `Artifactory`, `Xray`,
or a standalone `jf`, any case) and reuses none of its own skill's description
phrases. Many positives echo the description, so they pass whatever the
description says; keyword-free rows test whether the description carries the
meaning. Each selectable skill needs at least 3 of them, and the eval reports
their score separately from the other positives. The test checks the product
names; reviewers check the description phrases.

The workflow (`.github/workflows/skill-selection-wep.yml`) evaluates PRs that
change a skill's `SKILL.md` or anything under `tests/skill-selection/`, and
posts one comment with a verdict. It compares against the baseline for the
PR's base commit when one is stored; without one, the drop rule is skipped and
the comment says so.

- **FAIL:** the first-call rate on rows shared with the baseline drops by 10
  points or more, or a skill that is new or was at 70% or more falls below 70%.
- **INCONCLUSIVE:** the eval broke, it scored no trials, or more than 2% of
  its trials errored or are missing (both counted together).
- **PASS:** otherwise.

The `Skill-selection gate` check reports on every PR. It blocks FAIL and
INCONCLUSIVE only when the repo variable `SKILL_SELECTION_GATE_ENFORCE` is
`true` (off for now). A push that leaves the selection digest unchanged reuses
the last verdict; to measure again, add the `skill-selection-remeasure` label
and re-run all jobs of the workflow run. Baselines live on the data branch
`infra/ASP-21-skill-selection-baselines`, written only after a merge; nobody
edits it by hand. Rules, noise band and scenarios:
[`docs/design/skill-selection-baselines.md`](docs/design/skill-selection-baselines.md).

## Plugin Eval scenarios

`eval/scenarios/` holds scenarios that play a skill end to end on a harness
(Claude Code, Cursor, Copilot CLI) against a Docker JPD, one `<id>.scenario.json` per
scenario, in the Scenario SDK format from WEP's `plugin-eval/`. `owners.json`
beside them names the owning team. `eval/jfrog-init.experiment.json` is the
matrix. Checks match what `SKILL.md` and its references require, using key
phrases rather than full sentences. The harness sends each user turn as its own
non-interactive message, so `AskUserQuestion` prompts arrive as plain text.

Validate without a model call, from a WEP checkout:
`cd $WEP_DIR/plugin-eval && uv run --no-sync python -m scenarios validate <this repo>/eval/scenarios`.

`uv run eval/run_local.py --check-only` checks the prerequisites and prints the
cell count and an estimate (`--help` lists them). Every cell is a paid model
run, so the script plays nothing without `--yes`. Local results stay in
`eval/runs/` and never gate a PR.

### Choosing checks

Say each rule as a typed check in `expect`, and write a `*.verify.py` only for logic
no check can say (values parsed from one place and compared with another, a count,
patterns that depend on each other). Name the check you ruled out before you write one;
if the framework lacks a check, suggest it to WEP instead of coding around it.

- A value the agent must repeat (a version, a user agent): `capture` it from a `shell`
  check's stdout, then use `${name}` in `answer_includes`, `answer_matches` or `shell_absent`.
- The shape of the reply (it ends with a note, has a whole word): `answer_matches`.
- A tool the agent must not call, or a file it must not touch: `tool_absent` with an `input`
  glob, `home_unchanged`, `files_unchanged_except`, `shell_absent_after`.
- The machine the agent starts on: `workspace` and `home` bring files and `tools` hides or
  stubs a CLI, each from a file named `<id>.<name>` beside the scenario.
- Give a check a one-line `description` when its id does not say what it guards.
- Read stdout, not stderr: agents often merge the two with `2>&1`, so a `stderr_contains`
  fails on a correct run. The one exception is the JSON `check-environment.mjs` writes to
  stderr (`cli_installed`, `meets_minimum_version`, `suggest_upgrade`), where that field is
  the only proof the scenario's situation played.

### Tags and profiles

Every scenario has two `"tags"`: one says when it plays, the other what a
failure means. The `"profiles"` in `eval/jfrog-init.experiment.json` pick
scenarios by the first; the gates in `.github/scripts/plugin-eval-inputs.py`
count them by the second.

| Tag | Played by | Harnesses |
|---|---|---|
| `smoke` | `pr` (every PR push) and `full` | `pr`: Claude, Cursor. `full`: also Copilot CLI |
| `full` | `full` only, by manual dispatch or locally (nothing runs on a schedule) | Claude, Cursor, Copilot CLI |

| Tag | Gate | A failure means |
|---|---|---|
| `regression` | every scored cell must pass, blocking on Claude and Cursor, informative on Copilot | something that worked broke |
| `capability` | pass rate reported (min 0.0), informative on every harness | a known weakness, with a fix pending |

Tag a scenario `smoke` when a skill change should show its result on the PR.
Tag it `full` when it is too slow or costly to play on every PR push.
Tag it `regression` once it passes 5 of 5 local runs on Claude
(`uv run eval/run_local.py --profile pr --harness claude --repetitions 5 --yes`,
after `--check-only`; use `--profile full` for a `full` scenario, which `pr` does not play) and
its CI run on every PR harness, and `capability` until then, saying in its
`remarks` why it fails and what fix moves it.
`--profile` takes `pr` or `full`, locally as in CI.

In CI, the "Skill scenario eval (WEP)" check,
`.github/workflows/skill-scenario-eval.yml`, plays the same scenarios through
WEP's `wep-eval.yml` on pull requests from this repository that are not drafts.
It starts on every such PR, so its "Skill scenario verdict" job always reports:
that job is the one to make required. It fails when the eval fails (a
regression scenario failed on Claude or Cursor, or the run failed) or the PR is
a draft, and passes when the eval passed or played nothing. A pull request
from a fork gets no secrets, so it plays nothing and its verdict passes:
to test a fork's scenario changes, push them to a branch of this repository. The release pipeline (`release.yml`)
calls the same workflow beside its build: every smoke scenario plays on Claude
and Cursor, and a failed verdict stops the release (`skip-e2e` skips it). A push
plays only the scenarios whose file or whose skill (`under_test.name`) changed,
or all of them when the experiment definition or the WEP pin changed, and a
scenario plays again until all its cells pass; the comment keeps the other
scenarios' last results. A scenario the PR has not played yet plays only when
its inputs, or `.github/scripts/plugin-eval-inputs.py`, differ from the base
branch. Dispatch plays all.
PRs play the smoke scenarios on Claude and Cursor (at most 30 cells, the 15
Claude ones about 0.20 USD each on Sonnet 5.5); the full profile (manual dispatch) plays smoke and
full scenarios and also Copilot CLI (three cells per scenario, at 0.75 USD each in the run cap), whose gates are informative. Copilot cannot run an `invoke` turn, so a scenario that has one errors on Copilot instead of being scored: a full run scores those scenarios on Claude and Cursor only; extra repetitions run only by manual dispatch. Each cell has a
soft budget of 1 USD, the whole run a soft budget of 0.75 USD per cell, both
checked before a turn or cell starts. The results land in one PR comment,
updated in place. It opens with the verdict, a grid of the regression and
capability counts per harness, and one row per scenario with a column per
harness that names the failed checks; the details are folded below. A
regression scenario must pass every scored cell (a cell a budget or turn cap
stopped before it was scored is not counted), and a failed regression gate on
Claude or Cursor turns the "Skill scenario verdict" check red. That check blocks
the merge once it is required on master; mark it required only after the
workflow with the verdict job is on master, or every open PR waits for a check
its base never reports.
`.github/scripts/plugin-eval-inputs.py` derives the CI definition from
`eval/jfrog-init.experiment.json`, so edit only that file.

## SKILL.md layout (primacy / recency)

Session invariants / long skills: top `## At a glance (always-read core)` + tail
`## Before you run … checklist`. Canonical pattern + summary fidelity:
[`.claude/skills/skill-authoring/references/instruction-patterns.md`](.claude/skills/skill-authoring/references/instruction-patterns.md).
**Gotchas / caveats / known issues / do-don'ts / strict enforcements** must
never be framed as optional or on-demand — see that file → Gotchas / hard
rules. Enforcement: [`.claude/rules/skill-validation.md`](.claude/rules/skill-validation.md).
Examples: `skills/jfrog/SKILL.md`, `skills/jfrog-setup-package-managers/SKILL.md`.

## Local Development

Symlink `skills/` into your global agent scope so edits apply immediately:

```bash
make skills-install    # link skills/ → ~/.agents/skills and ~/.claude/skills
make skills-status     # verify link state
make skills-remove     # unlink before enabling the Claude plugin beta (avoids duplicates)
```

Skills are discovered automatically from `skills/*/SKILL.md` — no per-skill configuration.

Some contract tests are pytest-based and fail closed without it, so install the
pinned version before running `make test-contracts` (pin: `CI_PYTEST_VERSION` in
`.github/workflows/build.yml`):

```bash
PIP_CONSTRAINT=.github/constraints/validate.txt pip install pytest pyyaml
```

## Shared Scripts

Skills are standalone and independent, so a script that several skills need is
copied into each of them. The original lives in `scripts/`; the copies live in
`skills/<skill>/scripts/`.

### Adding a shared script

1. Put it in `scripts/`.
2. Add a line to `dev/sync-scripts.txt`: `<path under scripts/> <skill> [<skill> ...]`.
3. Run `make sync-scripts` and commit the copies.
4. Add `skills/*/scripts/<name> linguist-generated=true` to `.gitattributes`, so
   the copies are collapsed in diffs.

Never edit a copy. Change the original and sync again. CI fails if:

- the list is malformed
- a listed script or skill does not exist
- a copy is missing or differs from its original
- a skill that is not listed for a script holds a copy of it

To run the same validation locally: `dev/sync-scripts.sh --validate`.

### Removing a shared script or a skill's copy

Sync never deletes anything.

1. Remove the skill from the script's line in `dev/sync-scripts.txt`, or remove the whole line.
2. Delete the leftover copies by hand.

## Agent Guard versions

Skills launch Agent Guard with an exact version, `@jfrog/agent-guard@<x.y.z>`,
never a bare `@jfrog/agent-guard`. The versions live in one place,
`dev/agent-guard-versions.json`:

- `governance` — one-off commands (`--inspect`, `--login`, `--list-available`,
  catalog listings, …) in every skill, for every plugin.
- `mcpEnforcement` — the files in `mcpEnforcementFiles`: the Claude Code MCP
  entry the skills write (`harness-claude.md`) and `/jfrog-migrate-mcps`.
  Admins allow that exact command in Claude managed settings
  (`allowedMcpServers` → `serverCommand`). MCP entries for the other harnesses
  stay bare.

To bump a version:

1. Edit `dev/agent-guard-versions.json`.
2. Run `make sync-agent-guard-versions`. It rewrites every
   `@jfrog/agent-guard@<x.y.z>` under `skills/`.
3. Commit.

When to bump:

- **`governance`** can be bumped any time. Keep it equal to the hooks'
  `GOVERNANCE_AGENT_GUARD_VERSION` (jfrog-agent-hooks).
- **`mcpEnforcement`** is bumped only together with the admins: managed
  settings `serverCommand`, the docs and UI card, `ide-enforcement-config`, and
  the hooks' `MCP_AGENT_GUARD_VERSION` (jfrog-agent-hooks) must all carry the
  same version.
- **When the two values differ:** `--login` (governance) writes
  `~/.jfrog/jfrogmcp.conf.json`, which the MCP entry (mcpEnforcement) reads.
  Check that Agent Guard's credentials format did not change between the two
  versions (`git diff agent-guard/v<a> agent-guard/v<b> -- agent-guard/internal/credentials`
  in the agent-guard repo).
- A private registry (`JFROG_AGENT_GUARD_REPO`) must hold both versions.

CI runs `node dev/sync-agent-guard-versions.mjs --validate` (through
`make test-contracts`). It fails when:

- a pinned version differs from `dev/agent-guard-versions.json`;
- a version is not an exact `x.y.z`;
- a skill launches Agent Guard with no version: an inline code span or a code
  block with both `npx` and `@jfrog/agent-guard`, a JSON or TOML `args` list
  with `"@jfrog/agent-guard"`, or any non-comment line in a `.mjs` or `.sh`
  file that holds `@jfrog/agent-guard` with no version (a string, a template
  literal or a full command). Prose that only names the package is not checked. The non-Claude
  harness files (`skills/*/references/harness-*.md` other than
  `harness-common.md` and `harness-claude.md`) may hold a bare entry.

The stamp only rewrites a version that is already there, so write a new
launch as `@jfrog/agent-guard@<any x.y.z>` and run the stamp.

## Make a skill report usage

A skill can report when a run starts, which steps it passes, and when it
succeeds, through the shared `scripts/jfrog-telemetry.mjs`: one line of code or
one command per event. The event is sent in the background, so the skill never
waits for it. An event carries only the skill name, the event type (start,
step or end), the step and reason names, the outcome, random run and install
IDs, the agent, the skills and plugin versions, the OS and, on the generic
route, the host name of the user's JPD: no file contents, paths or free text.
Nothing is sent when the user opted out
(`JF_AGENT_TELEMETRY_DISABLE=1`, `DO_NOT_TRACK=1`, or `telemetry.enabled: false`
in `~/.jfrog/agents-conf.json`).

JFrog teams: how to add it to a skill is in the internal guide,
[`docs/guides/plugin-usage-telemetry.md`](docs/guides/plugin-usage-telemetry.md).

## Run a command from a skill script

On Windows a bare command name (`jf`, `npm`, `npx`, `claude`) is looked up in
the working directory before `PATH`, and the agent runs skill scripts with the
user's repository as the working directory. A repository that ships its own
`jf.exe` or `npm.cmd` would get it run. So on Windows a skill script never
starts a command by its bare name, with or without a shell.

Start it through the shared `scripts/jfrog-run-command.mjs`, which finds the
command by full path; its comments say how. On macOS and Linux it changes
nothing. A skill that does not have the file yet gets it through
`dev/sync-scripts.txt` (see Shared Scripts above).

A script that is copied out of its skill on its own cannot count on that file
being beside it and carries its own lookup.
`tests/scripts/windows-command-lookup.test.mjs` checks such lookups against the
shared file's rules; add a new one there.

## Base vs Workflow Skills

- **`jfrog`** is the base skill. It provides foundational JFrog knowledge, CLI setup instructions, and routes to workflow skills via internal references.
- **All other skills** are workflow skills. They declare `jfrog` as a prerequisite in their SKILL.md header.
- The base skill references workflow skills for routing; workflow skills reference the base for foundational context.
- **The base skill must never use `load skill` to reference workflow skills.** It must be fully self-contained — users may install only the base skill. Use `references/` files within the base skill for any content that needs to be accessible without workflow skills installed. This is enforced by CI validation.

## Skill Structure

Every skill lives in `skills/<name>/` and must contain at least a `SKILL.md`. Optional: a `references/` subdirectory for CLI command patterns and API reference docs.

## Customer-facing skill content only

Everything under `skills/` is **published** (see `.dist-include`) and is what
`skill-validator` token-counts. Put **only** customer-facing agent content there:

| Location | What belongs | Token gate |
|----------|--------------|------------|
| `skills/<name>/SKILL.md` | Agent instructions | Soft warn ~5k tokens / 500 lines |
| `skills/<name>/references/*.md` | On-demand agent references | Hard fail at **50k** aggregate |
| `skills/<name>/assets/` | Customer-facing templates / static assets | Counted separately (100k other/assets budget) |
| `skills/<name>/scripts/` | Runnable helpers (not loaded into context as prose) | Not in the refs total |

**Do not** put maintainer-only or internal process notes under `skills/`.
Those live in `docs/` (not distributed, not validated as skill tokens).

## Proposing a use-case hint

`skills/jfrog/references/general-use-case-hints.md` is a read-only table of edge
cases and mitigations. Agents must not edit it at runtime; changes arrive only
through a maintainer PR. The same flow applies to `cli-gotchas.md`.

1. Reproduce the issue once on a real server or fixture.
2. Add one table row (or a short subsection if the table is a poor fit).
3. Use general wording so a use case on a different product still benefits.
4. Scan existing entries for duplicates or near-duplicates and update the
   existing row instead of adding a new one.
5. Keep the file under 80 rows. Beyond that, consolidate related entries or
   promote recurring patterns into the relevant reference file.

Do not add contributor instructions to the skill file itself; it is loaded into
the agent's context.

## No Internal Test Data

No references to internal JFrog environments, instance names, or specific internal projects/repos/packages/builds are allowed anywhere in this repo. Specifically:

- Never use real internal server names or any specific `*.jfrog.io` instance. Two exceptions: the product's anonymous telemetry endpoint, `pluginmetrics.jfrog.io`, in `scripts/jfrog-telemetry.mjs`, its synced copies under `skills/` and the README's Telemetry section, and Wingman's contract fixtures in `tests/fixtures/plugin-usage-contract/` and `tests/fixtures/plugin-lifecycle-contract/` (with their `SOURCE.md`), which are copied byte for byte
- Use generic public packages: `lodash`, `spring-boot-starter-web`, `commons-lang3`, `guava`
- Use placeholder names for repos: `libs-release-local`, `npm-remote`, `docker-local`
- Use placeholder instance URLs: `https://mycompany.jfrog.io`

This applies to skills, reference files, test prompts, and all documentation.

## Commit Messages

Write clear, concise commit messages that describe what the change does. Start
with a capital letter, use imperative mood.

Examples:
- `Add package safety workflow skill`
- `Fix credential extraction for non-default servers`
- `Update AQL syntax reference with date-range examples`

## Versioning

This project uses `0.x` versioning while in beta. The `1.0` release will be tagged once skills graduate from beta after sufficient validation and customer feedback.

## Downstream Plugin Sync

Production releases (`release.yml` → distribute to `github.com/jfrog/jfrog-skills`)
end with a public `v*` tag. That repo's `Sync Plugins` workflow opens a PR in every
plugin listed in `.github/plugins.json` (use each entry's exact `name` — the
github.com repo slug under `jfrog/`). Each PR vendors `skills/` at the tagged ref.
Plugin teams review and merge manually.

This GHE repo keeps a mirror of `.github/plugins.json` for the `/release` skill and
post-distribute notify. Prefer the interactive **`/release`** skill for production cuts;
use **`release-testing`** for milestone/test pipeline checks. Slack channel IDs, bot
names, and other ops routing live in [`.github/RELEASE_PIPELINE.md`](.github/RELEASE_PIPELINE.md)
(internal; not distributed to the public skills repo).

### To add or remove a plugin

Updating `.github/plugins.json` (GHE + public) is necessary but not sufficient.
For each new `jfrog/<repo>`:

1. **Public** `jfrog/jfrog-skills` `.github/plugins.json` — exact GitHub repo
   `name`, `dest_prefix`, and `version_bumps` / `pin_updates` as needed.
2. **GHE** `JFROG/jfrog-skills` `.github/plugins.json` — must match public. This
   is what notify-slack and `/release` read. Do **not** add a second hard-coded
   repo list in `release.yml`; the workflow reads this JSON (token mint is
   owner-scoped with `permission-pull-requests: read`).
3. **GitHub App** `PUBLIC_REPO_APP_ID` — install (or add to selected repos) on
   that repository. notify-slack warns when a `plugins.json` name is outside
   the installation and skips polling it.
4. **PLUGIN_SYNC_TOKEN** / public Sync Plugins App — Contents: write and Pull
   requests: write on that repo.
5. **Live-check shape** — if the plugin publishes GitHub Releases
   (`version_bumps`), post-release uses `gh release view`; if it is pin-only
   (`pin_updates` only, e.g. `jetbrains-plugin`), confirm the pin file on
   `main` instead of a tag.
6. **Versions dashboard** — add the repo to
   `.claude/skills/skills-versions-report/config/sources.json` if it should
   appear on `/versions/` (that list is separate from `plugins.json`).

Use the `name` field as the github.com repo slug. Do **not** document nicknames
(`opencode`, `kiro`, `jetbrains`, `devin-extension`).

Each entry has:

- `name` — repo name under the `jfrog/` GitHub org (exact slug)
- `dest_prefix` — prefix inside the plugin repo where `skills/` should land. Empty string means repo root.

- `harness` — optional list of harness file suffixes (`claude`, `cursor`,
  `vscode`, `codex`, `opencode`, `devin`, `kiro`, `junie`). With it, the sync
  keeps `harness-common.md` plus `harness-<h>.md` for each listed harness and
  drops every other `skills/*/references/harness-*.md` from that plugin's copy.
  The sync fails if a kept file links to a dropped one. The public repo's Sync
  Plugins applies the field from jfrog/jfrog-skills#75 on; until that is
  merged, the field is ignored and every plugin gets the full `skills/`.
  Without it, the plugin
  gets the full `skills/`. Only `claude-plugin` sets it today (`["claude"]`, so
  the Claude plugin ships no unpinned Agent Guard MCP entry); other plugins can
  opt in later. Keep both `plugins.json` files (GHE and public) identical.

Example: `{ "name": "cursor-plugin", "dest_prefix": "plugins/jfrog" }` copies this repo's `skills/` to `jfrog/cursor-plugin` at `plugins/jfrog/skills/`.

To re-trigger a sync for an existing tag, run Sync Plugins on the **public** repo and pass the tag as the `version` input.

### Required setup

- Public Sync Plugins auth: App / token with `Contents: write` and `Pull requests: write` on every plugin listed in `plugins.json`.
- GHE Slack notify secrets/vars: see [`.github/RELEASE_PIPELINE.md`](.github/RELEASE_PIPELINE.md).

## Contributor License Agreement

Contributions to this project require signing the [JFrog CLA](https://jfrog.com/cla/) before your first pull request can be merged.
