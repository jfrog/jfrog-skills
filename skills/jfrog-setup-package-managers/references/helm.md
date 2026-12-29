# Helm

MUST read before `jf setup helm` and before writing any `oci://` ref,
`helm repo add`, or `Chart.yaml` `dependencies[].repository`. Hard rule, not a tip.

- **Helm — prefix or stop.** Setup is login-only: `jf setup helm` runs
  `helm registry login` and writes no repo config. First learn the repo's
  package type: the session table's helm URL is `oci://<host>/<repoKey>` for
  an OCI repo and `https://<host>/artifactory/<repoKey>/` for a classic one.
  With no table row, run `jf api "/artifactory/api/repositories/<repoKey>"`
  and read `packageType` (`helm` is classic, `helmoci` is OCI); reading the
  type of the resolved key is not choosing a repo. Only when both are missing,
  treat it as OCI. For OCI, rewrite `oci://<public-host>/…` to
  `oci://<host>/<repoKey>/…` in every `oci://` ref and in `Chart.yaml`
  `dependencies[].repository`. A classic `helm` repo serves `index.yaml`, not
  OCI, and `jf setup helm` does not authenticate it: the user runs `helm repo
  add <name> https://<host>/artifactory/<repoKey>/ --username <user>
  --password-stdin` themselves, with their own Artifactory user and an access
  token typed at the prompt. Show the command with placeholders; never read,
  echo or store the secret. Tell the user Helm saves that credential in its
  `repositories.yaml`. Then use `<name>/<chart>` and set each `Chart.yaml`
  `dependencies[].repository` to that URL (or `@<name>`); do not write
  `oci://` refs for it. Never `helm repo add` a public URL; private/internal
  hosts stay as-is.
