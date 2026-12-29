# Node — npm, pnpm, Yarn

MUST read before `jf setup yarn` and before any `yarn` command in a governed
project. Hard rules, not tips.

## Yarn

- **Yarn** — Yarn Classic (1.x) is APR zero-touch only for `~/.yarnrc`:
  `jf setup yarn` writes it, but Yarn 1 reads `always-auth` and the token only
  from the npm config, never `~/.yarnrc`, and sends the token for an unscoped
  package only with `always-auth`. So run `jf setup npm` for the same repo
  **before** `jf setup yarn` (the `~/.npmrc` token is the one Classic uses; do
  not call yarn set up when the npm row failed), and run every Classic install as
  `npm_config_always_auth=true yarn add <pkg> --registry <URL>`. A bare `yarn`
  still gets a 401, so the final report tells the user that every Classic `yarn`
  command needs `npm_config_always_auth=true`. When a project `.npmrc` or
  `.yarnrc` sets a registry on another host, or `npm_config_registry` does, that
  registry beats `~/.yarnrc`: keep `--registry <URL>` on every Classic command
  and say why in the report. Write env prefixes per shell: bash `VAR=1 yarn add …`,
  PowerShell `$env:VAR='1'; yarn add …`, cmd `set VAR=1&& yarn add …`. Yarn Berry
  (2+) ignores `~/.yarnrc` and `jf setup yarn` only knows the Classic keys, so
  never run it for Berry; route each command with
  `YARN_NPM_REGISTRY_SERVER=<URL> YARN_NPM_ALWAYS_AUTH=true yarn add <pkg>`. The
  credential is the user's own `npmAuthToken`: the user adds it to
  `~/.yarnrc.yml` in an editor (`yarn config set` needs the value on the command
  line), never a token on a command line. Corepack's own download of the pinned
  Yarn is outside this routing: if it fails, tell the user, never change
  `packageManager` or install yarn globally. Classic `yarn.lock` `resolved` URLs: swap `http(s)://registry.yarnpkg.com/` or
  `http(s)://registry.npmjs.org/` for `<URL>` (the npm repo URL with its trailing slash, e.g. `https://mycompany.jfrog.io/artifactory/api/npm/npm-virtual/`); URLs not under `<URL>`: ask first.

## Yarn flavor (Classic or Berry)

Decide the flavor before Step 3 (SKILL.md Step 1 links here):

| Manifest / signal | Package manager |
|---|---|
| `yarn.lock` | `npm` (+ `yarn` when the project is Yarn Classic). Decide the flavor like APR (`yarn-flavor.mjs`), nearest folder first and walking up parent folders to the home folder: `packageManager` (`yarn@1.x` Classic, `yarn@2+` Berry), then `.yarnrc.yml` (Berry), then a `.yarnrc` `yarn-path` or `.yarn/releases/yarn-<major>.…` file naming the major (Classic only when every such file names `yarn-1.…`; when they disagree, or `.yarn/releases` is empty or holds another name, the project is Berry), then a `yarn.lock` whose first lines hold Berry's `__metadata:` entry (Berry only: a Classic lockfile never has one), and only when none of those decides, `YARN_IGNORE_PATH=1 COREPACK_ENABLE_NETWORK=0 yarn --version` (PowerShell and cmd: run it in a child process so the variables do not stay set in the shell, `cmd /c "set YARN_IGNORE_PATH=1&& set COREPACK_ENABLE_NETWORK=0&& yarn --version"`; the two variables keep it from running a checked-in `yarn-path` script or downloading Yarn). A `1.x` result is Classic; `2.x` or later is Berry; a failed or unparseable result is unknown. Berry and unknown → no `jf setup yarn`; Berry uses the per-command route above |
