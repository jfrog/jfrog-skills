# Docker / Podman

MUST read before `jf setup docker|podman` and before writing any image ref.
Hard rule, not a tip: a bare image ref pulls from Docker Hub.

- **Docker / Podman — prefix or stop.** `jf setup docker` writes creds only;
  a bare image ref hits Docker Hub. Complete setup, then use
  `<host>/<repoKey>/<img>` in every image ref: `pull`/`run`/`create`, `FROM`
  (`docker build`, `buildx`), compose `image:`, devcontainer. Public hosts too
  (`ghcr.io/…`); private/internal hosts, `scratch` and earlier stage names
  stay as-is. Say what you change in an existing file. Before
  `jf setup docker|podman`, run `docker info` (or `podman info`) with a short
  timeout: the login needs a running daemon. If it fails, stop and show the
  command's error. Ask the user to start Docker (`podman machine start` for
  Podman) when the daemon is down; for a socket permission error, say so
  instead. Do not offer another repo key for that failure.
