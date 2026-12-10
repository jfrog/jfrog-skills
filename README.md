# JFrog Skills

> **Beta Notice:** This software is in beta and licensed under the [Apache License 2.0](LICENSE). For clarity: This software is provided "as-is" without warranty of any kind. Behavior, APIs, conventions, and structure may change without notice between releases. JFrog makes no guarantees of backward compatibility during the 0.x release cycle. Use in production environments is at your own risk.

This repository ships AI agent skills for the JFrog Platform: 

- **`jfrog`** (required): The base skill covering CLI setup, artifact operations, security queries, AQL, and GraphQL. All other skills depend on it.
- **`jfrog-package-curation`**: A workflow skill for package safety checks, curation-aware downloads, and root-causing package install/resolve/download failures caused by JFrog Curation — correlating index-time (CVS) and download-time audits via the JFrog MCP curation tools for the troubleshooting path (MCP only — no `jf` CLI). Requires `jfrog`.
- **`jfrog-ai-catalog`**: A workflow skill to discover, install, update, and publish agent skills and agent plugins in the JFrog AI Catalog. Requires `jfrog`.
- **`jfrog-reference-architecture`**: A workflow skill for topology, sizing, deployment patterns, and use-case selection using the [JFrog Platform Reference Architecture](https://jfrog.com/reference-architecture/) (live `WebFetch`, primarily [llms-full.txt](https://jfrog.com/reference-architecture/llms-full.txt)). Requires `jfrog` for vocabulary only; no CLI needed for planning.
- **`jfrog-setup-package-managers`**: A workflow skill that binds local package managers (npm, pip, maven, go, docker, …) to Artifactory via `jf setup` and records the workspace binding in `.jfrog/local/package-resolution.json`. Requires `jfrog`.

Install them in your AI coding agent and interact with JFrog through natural language. The `jfrog` skill must always be installed — workflow skills build on top of it.

## Requirements

- [`jf` CLI](https://jfrog.com/getcli/) **≥ 2.100.0** (required for `jf api`), `curl`, and `jq` on PATH
- A configured JFrog instance (`jf config add`)

## Installation

From remote repository:

```bash
npx skills add https://github.com/jfrog/jfrog-skills.git -g \
    --skill jfrog \
    --skill jfrog-package-curation \
    --skill jfrog-ai-catalog \
    --skill jfrog-reference-architecture \
    --skill jfrog-setup-package-managers
```

From a local clone:

```bash
npx skills add . -g \
    --skill jfrog \
    --skill jfrog-package-curation \
    --skill jfrog-ai-catalog \
    --skill jfrog-reference-architecture \
    --skill jfrog-setup-package-managers
```

The `-g` flag installs into the global scope (recommended). Drop it to install into the current project only. Run `npx skills --help` for more usage information.

## Feedback

This project is in beta and your feedback directly shapes what comes next. If something doesn't work as expected, a prompt produces surprising results, or you have ideas for new capabilities, we want to hear about it.

- **Open an issue** on this repository for bug reports, feature requests, or general feedback.
- **Email us** at `skills.feedback@jfrog.com`.

## What Can You Do With This?

<!-- markdownlint-disable MD028 -->

### Search and Download Artifacts

Download, search, version queries, metadata, evidence.

Try asking:

> What's the latest version of *package-name*?

> Download *package-name* version *X.Y.Z* from *repo-name*

> What versions of *package-name* are available between *X* and *Y*?

> Find all artifacts matching *pattern* in *repo-name*

> Show me metadata for *artifact-name* in *repo-name*

> List all artifacts under groupId *group-id* in *repo-name*

> I have a file with SHA256 `abc123...`. Find it in Artifactory

> Find recently modified items under path *repo-name*/*path*

> Download the JAR, sources, and javadoc for guava 33.2.1-jre from libs-release-local

> List all tags for Docker image `myapp` in docker-local

### Manage Security and Vulnerabilities

CVE lookups, upgrade safety checks, security profiles, exposures (secrets, IaC, application security).

Try asking:

> Does *package-name* version *X.Y.Z* have any known vulnerabilities?

> Is it safe to upgrade to *package-name* version *X.Y.Z*?

> Which of my artifacts are affected by *CVE-ID*?

> Give me a full security profile for *package-name* version *X.Y.Z*

> Show me exposure findings for *repo-name*. Any leaked secrets or IaC issues?

> What application security risks has Xray found in *build-name*?

### Work with Compliance and Curation

Curation status, license risks, audit events, violation tracking.

Try asking:

> Is *package-name* version *X.Y.Z* approved?

> Any license risks for *package-name* version *X.Y.Z*?

> Show me curation audit events from the last 7 days

> Summarize curation activity this month: how many packages were blocked and why?

> `npm install` fails with ETARGET for *package-name*@*X.Y.Z* — is Curation removing that version from the index?

> Why do I get a 403 on *package-name*@*X.Y.Z* even though the version is in the registry?

### Examine Builds and Provenance

Build info, artifact-to-build tracing, checksum verification.

Try asking:

> Show me the artifacts, dependencies, and VCS info for *build-name* build *N*

> Which build produced *artifact-name* in *repo-name*?

> Show me the last 5 builds of *build-name*

> What artifacts were produced by the last build of *build-name*?

> What changed between build *N* and build *M* of *build-name*?

### Manage Storage and Cleanup

Stale artifacts, large files, download activity, property queries.

Try asking:

> Find artifacts in *repo-name* not downloaded in the last 3 months, larger than 1MB

> What are the largest files in *repo-name*?

> Show me the top 20 most downloaded artifacts in *repo-name*

> Show me artifacts in *repo-name* that have never been downloaded

> Find all SNAPSHOT JARs in *repo-name* created more than 90 days ago

> Find all files in *repo-name* modified in the last 7 days

> Show me artifacts uploaded by *username* in the last 60 days

> Find all artifacts in *repo-name* with property *key*=*value*

> Find all JARs in *repo-name* larger than 50MB or created in the last 3 days

> Find all files in *repo-name* but exclude anything under *path*

> Show me everything Artifactory knows about *artifact-name* in *repo-name*

> I have SHA-256 `d919d904...`. Which repos and paths contain this artifact?

### Administer your JFrog Platform

CLI setup, multi-instance management, access tokens.

### Discover and Install AI Catalog Skills and Plugins

Browse, install, update, and publish agent skills and agent plugins hosted in the JFrog AI Catalog.

Try asking:

> What skills are available in my JFrog AI Catalog?

> Install the *skill-name* skill from my JFrog AI Catalog

> What skills do I have installed from the JFrog AI Catalog?

> Show me the versions of *skill-name* in my JFrog AI Catalog

> Update the *skill-name* skill from the JFrog AI Catalog to the latest version

> Publish the skill at *path* to my JFrog AI Catalog

> What plugins are available in my JFrog AI Catalog?

> Install the *plugin-name* plugin from my JFrog AI Catalog

> What plugins do I have installed from the JFrog AI Catalog?

> Show me the versions of *plugin-name* in my JFrog AI Catalog

> Update the *plugin-name* plugin from the JFrog AI Catalog to the latest version

> Publish the plugin at *path* to my JFrog AI Catalog

### Plan topology, sizing, and deployment

Uses the [JFrog reference architecture](https://jfrog.com/reference-architecture/) site (live fetch). Install `jfrog-reference-architecture`.

Try asking:

> What sizing should I set for Artifactory given our peak traffic?

> Should we use JFrog SaaS or self-managed for a single-site production setup?

> We need disaster recovery across two regions — which documented use case fits?

> List all documented reference-architecture use cases for multi-site

> How should I deploy Artifactory on EKS with the official Helm chart?

> Active-active vs active-passive — which pattern matches our needs?

### Bind Package Managers to Artifactory

Configure npm, pip, maven, go, docker, and more to resolve from Artifactory via `jf setup`. Install `jfrog-setup-package-managers`.

Try asking:

> Set up npm to resolve from Artifactory

> Configure my package managers to use JFrog

> Bind pip and maven to my JFrog repositories

### Execute Multi-Step Workflows

The skill also handles real-world scenarios that span multiple capabilities:

> I want to upgrade *package-name* to the latest safe version. Show me available versions, check for vulnerabilities and curation status, and download the best candidate.

> Which build produced *artifact-name* in *repo-name*? Show me build info, VCS commit, and verify the checksum.

> Which packages in *repo-name* have critical CVEs? Check curation status for the top 3 and whether they've been downloaded despite the vulnerability.

> Set up the JFrog CLI, show me available repositories, download *package-name* from *repo-name*, and check it for vulnerabilities.

> Analyze Docker image *image:tag* in *repo-name*: layers, size, and security findings

> Verify that `./lib/my-artifact.jar` hasn't been tampered with. Check it against Artifactory and show me its build provenance

> Search for all *package-name* packages across our repos. Show me metadata, curation status, and any CVEs.

<!-- markdownlint-enable MD028 -->

## How It Works

When your agent receives a JFrog-related request, it reads the skill and matches the task to the appropriate reference files. It loads only the context needed for the current operation, typically 1-3 reference files, keeping the agent focused and efficient. Most operations execute through the `jf` CLI or REST/GraphQL APIs; a few workflows (e.g. `jfrog-package-curation`'s curation-troubleshooting path) are MCP-only.

See [ARCHITECTURE.md](ARCHITECTURE.md) for architecture details.

## Telemetry

Some skills may report a small usage event while they run, so JFrog can see which skills
are used. This applies whether you install the skills on their own or through a JFrog
plugin, and is separate from JFrog CLI usage reporting; each has its own switch.

**When it runs.** While a reporting skill runs, sometimes by having the agent run one short
command. The event is sent from a hidden background process that never delays the agent.

**What it sends.** What sent it (for example, a skill) and its name, its progress and
outcome, a random run ID, a random install ID (one per OS user), the coding agent, the
skills and plugin versions, and the OS family. When the event goes to the JFrog endpoint
below, it also carries your JFrog Platform's host name (without the port), if there is one.
It does not send prompts, code, file paths, usernames, emails or tokens. When the JFrog CLI
has a server for your JFrog Platform, the event is sent through it with that server's
sign-in, and your JFrog Platform stores a hashed user ID with it.

**Where it goes.** Your JFrog Platform first (`telemetry.jpdUrl` in
`~/.jfrog/agents-conf.json`, `JFROG_URL`, `JF_URL`, or the JFrog CLI default server). If
none is found, or your JFrog Platform can't be reached or turns the event away (other than
with 400, 413, 422 or 429, which drop it), it goes to a JFrog endpoint in the EU
(`https://pluginmetrics.jfrog.io`). The anonymous send honors `HTTPS_PROXY` and
`NO_PROXY`.

**Local files.** `~/.jfrog/telemetry/` (install ID, run ID and backoff state) and
`~/.jfrog/logs/agent-hooks.log`. With a JFrog plugin, in an agent's sandbox, events that
can't be sent wait in a per-user temp folder (`jfrog-telemetry-<uid>`; at most 200, up to 30
days) until the plugin's session starts send them.

**Turn it off.** Set any one of `JF_AGENT_TELEMETRY_DISABLE=1`, `DO_NOT_TRACK=1`, or
`"telemetry": { "enabled": false }` in `~/.jfrog/agents-conf.json`. With telemetry off, no
event is sent and no background process starts.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions, naming rules, and guidelines.
