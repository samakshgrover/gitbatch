# gitbatch

Concurrent branch batch-processing CLI and composable pipeline for bare Git repositories.
Isolates errors per branch across validation, rendering, commit, and push so one branch failure never stops sibling branches.

## Requirements

- Node.js `>= 20.0.0`
- `git` available on `PATH`

## Install

```bash
npm install -g gitbatch
# or run directly without installing:
npx gitbatch --help
```

## Quick Start

```bash
# Dry-run template changes on matching branches from a remote repository
gitbatch --repo=https://github.com/org/repo.git --tag=v1.2.3 --dry-run

# Apply changes across matching branches with custom variables
gitbatch \
  --repo=git@github.com:org/repo.git \
  --branch="^UAT-HELM.*" \
  --files=.env,Jenkinsfile \
  --tag=v1.2.3 \
  --var ENV=uat

# Ephemeral clone in CI (deleted automatically on success or failure)
gitbatch --repo=https://github.com/org/repo.git --no-cache --tag=v1.2.3

# Run custom JavaScript/TypeScript transform logic per file
gitbatch --repo=https://github.com/org/repo.git --render=./render.mjs --no-report
```

## CLI Reference

```text
gitbatch [options]
gitbatch cache <list|remove|prune|clear> [options]
gitbatch help [cache]
```

### Repository & Cache Options

| Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `-r, --repo <url>` | `REPO_URL` | — | Remote Git clone URL (HTTPS, SSH, or local path); manages a bare mirror automatically |
| `-d, --dir, --repo-dir <path>` | `REPO_DIR` | `./repo.git` | Existing local bare repo path when `--repo` is omitted |
| `-R, --remote <name>` | `GIT_REMOTE` | `origin` | Git remote name used for `fetch` and `push` |
| `--cache-dir <dir>` | `CACHE_DIR` | `$XDG_CACHE_HOME/gitbatch` or `~/.cache/gitbatch` | Cache directory for bare clones |
| `--no-cache` | `NO_CACHE=true` | `false` | Clone into a temp directory and remove it on exit |
| `--fresh` | `FRESH_CLONE=true` | `false` | Delete existing cached clone for `--repo` before cloning |
| `--remove-after` | `REMOVE_AFTER=true` | `false` | Delete the managed cached clone after the run completes |
| `--cache-ttl <hours>` | `CACHE_TTL_HOURS` | — | Prune cached clones older than `<hours>` before running |

### Branch Selection & Editing Options

| Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `-b, --branch, --pattern <regex>` | `BRANCH_PATTERN` | `^UAT-HELM.*` | JS RegExp matching target branches |
| `-f, --file <path>` | — | `.env`, `Jenkinsfile` | Target file to validate and render (repeatable) |
| `--files <a,b,...>` | `TARGET_FILES` | `.env,Jenkinsfile` | Comma-separated list of target files |
| `-t, --tag, --image-tag <tag>` | `IMAGE_TAG` | `latest` | Value for `{{IMAGE_TAG}}` placeholder |
| `--var <KEY=VALUE>` | — | — | Custom `{{KEY}}` template variable (repeatable) |
| `--render <module>` | — | — | Path to a JS/MJS/TS module exporting `default` or named `render` |
| `-m, --message <msg>` | `COMMIT_MESSAGE` | `chore: render deployment templates` | Commit message for updated branches |

### Execution, Reporting & General Options

| Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `-c, --concurrency <n>` | `CONCURRENCY` | `8` | Max concurrent branch workers |
| `--push-concurrency <n>` | `PUSH_CONCURRENCY` | `4` | Max concurrent per-branch `git push` calls |
| `--report <path>` | `REPORT_PATH` | `./branch-report.json` | JSON report output path |
| `--no-report` | — | `false` | Print summary without writing the JSON report file |
| `--dry-run` | `DRY_RUN=true` | `false` | Preview changes without writing objects, refs, or pushing |
| `-h, --help` | — | — | Show full CLI help |
| `-v, -V, --version` | — | — | Print `gitbatch` version |

### Custom Renderer (`--render`)

Pass `--render=./render.mjs` to replace the built-in `{{KEY}}` template renderer with custom per-file logic:

```js
// render.mjs
export default async function render(filePath, content, branch) {
  if (filePath === ".env") {
    return content.replace(/^BRANCH_NAME=.*/m, `BRANCH_NAME=${branch}`);
  }
  return content;
}
```

### Cache Subcommands

```bash
gitbatch cache --help
gitbatch cache list [--cache-dir <dir>]
gitbatch cache remove [--repo=<url> | <url>] [--cache-dir <dir>]
gitbatch cache prune [--cache-ttl <hours>] [--cache-dir <dir>]
gitbatch cache clear [--cache-dir <dir>]
```

- Cache directory names are derived from a credential-stripped URL hash, so rotated tokens reuse the same cache.
- Locked repositories (held by an active PID `.lock` file) are skipped during `prune` and `clear`.

### Output, Report Schema & Exit Codes

Each branch produces one result entry in `branch-report.json`:

- `updated` — rendered diff committed and pushed (or previewed under `--dry-run`)
- `unchanged` — validated successfully with no content changes
- `invalid` — skipped during validation (missing required file, symlink, or unreadable ref)
- `failed` — failed during read, render, commit, or push (other branches continue unaffected)

Exit codes:

- `0` — run finished with zero `failed` branches (`unchanged` and `invalid` branches exit `0`)
- `1` — one or more branches `failed`, or a repo-level precondition aborted the pipeline
- `2` — invalid CLI usage, flag syntax, or unknown subcommand

## Programmatic Usage

```ts
import {
  filterBranches,
  getBranches,
  isGitRepo,
  pipeline,
  prepareRepo,
  processBranches,
  proxyConsole,
  report,
  sanitize,
  sync,
  tap,
  validateFile,
} from "gitbatch";

await pipeline(
  proxyConsole,
  prepareRepo,
  isGitRepo,
  sync,
  getBranches,
  sanitize,
  tap,
  filterBranches("^UAT-HELM.*"),
  tap,
  validateFile([".env", "Jenkinsfile"]),
  tap,
  processBranches,
  report,
)();
```
