import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { redactUrlSecrets } from "./git.ts";
import {
    createDefaultContext,
    parseCliArgs,
    pipeline,
    type CliOptions,
    type PipelineContext,
    type RenderFn,
} from "./pipeline.ts";
import {
    clearCache,
    getDefaultCacheDir,
    listCachedRepos,
    pruneStaleCache,
    removeCachedRepo,
} from "./repo.ts";
import { report } from "./report.ts";
import {
    cleanupRepo,
    filterBranches,
    getBranches,
    isGitRepo,
    prepareRepo,
    processBranches,
    proxyConsole,
    sanitize,
    sync,
    tap,
    validateFile,
} from "./steps.ts";

class CliUsageError extends Error {}

function getPackageVersion(): string {
    try {
        const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
        const parsed = JSON.parse(raw) as { version?: string };
        return parsed.version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
}

export function formatCacheHelp(): string {
    return `gitbatch cache — Manage cached bare Git repositories

Usage:
  gitbatch cache <subcommand> [options]

Subcommands:
  list                            List cached bare repositories, remote URLs, and lock status
  remove, rm [<url>]              Delete cached clone for a repository URL (or pass --repo=<url>)
  prune                           Delete cached clones and leftover temp dirs older than TTL
  clear                           Delete all unlocked cached clones in the cache directory

Options:
  -r, --repo <url>                Target repository URL (for "remove" / "rm")
      --cache-dir <dir>           Cache directory override (default: $XDG_CACHE_HOME/gitbatch
                                  or ~/.cache/gitbatch) [env: CACHE_DIR]
      --cache-ttl <hours>         Max age in hours before pruning (default: 24) [env: CACHE_TTL_HOURS]
  -h, --help                      Show this cache help message

Notes:
  - Cache entries are keyed by normalized repository URL (credentials stripped, so rotating
    tokens reuse the same cache directory).
  - Entries locked by a live gitbatch PID are skipped during "prune" and "clear".

Examples:
  gitbatch cache list
  gitbatch cache remove --repo=https://github.com/org/repo.git
  gitbatch cache remove git@github.com:org/repo.git
  gitbatch cache prune --cache-ttl=48
  gitbatch cache clear --cache-dir=/tmp/gitbatch-cache
`;
}

export function formatHelp(): string {
    return `gitbatch — Concurrent branch batch-processing CLI for bare Git repositories

Clones or reuses a bare mirror repository, syncs all branches, filters branch names by
regex, validates required files, renders edits in-memory via Git plumbing (no working-tree
checkouts), commits, and pushes each branch independently so one branch failure never stops
other branches.

Usage:
  gitbatch [options]
  gitbatch cache <list|remove|prune|clear> [options]
  gitbatch help [cache]

Repository & Cache Options:
  -r, --repo <url>                Remote clone URL (HTTPS, SSH, or local path). Automatically
                                  clones/syncs a managed bare mirror [env: REPO_URL]
  -d, --dir, --repo-dir <path>    Existing local bare repo path when --repo is omitted
                                  (default: "./repo.git") [env: REPO_DIR]
  -R, --remote <name>             Git remote name to sync and push to (default: "origin")
                                  [env: GIT_REMOTE]
      --cache-dir <dir>           Directory for cached bare clones (default: $XDG_CACHE_HOME/gitbatch
                                  or ~/.cache/gitbatch) [env: CACHE_DIR]
      --no-cache                  Clone into an ephemeral temp dir and delete on exit (even on error)
                                  [env: NO_CACHE=true]
      --fresh                     Delete any cached clone for --repo before cloning anew
                                  [env: FRESH_CLONE=true]
      --remove-after              Delete the managed cached clone after the run completes
                                  [env: REMOVE_AFTER=true]
      --cache-ttl <hours>         Prune cached clones older than <hours> before running
                                  [env: CACHE_TTL_HOURS]

Branch Selection & Editing Options:
  -b, --branch, --pattern <regex> JS RegExp used to select branches (default: "^UAT-HELM.*")
                                  [env: BRANCH_PATTERN]
  -f, --file <path>               Target file path to validate and edit; repeat for multiple files
      --files <a,b,...>           Comma-separated target files (default: ".env,Jenkinsfile")
                                  [env: TARGET_FILES]
  -t, --tag, --image-tag <tag>    Value for {{IMAGE_TAG}} placeholder (default: "latest")
                                  [env: IMAGE_TAG]
      --var <KEY=VALUE>           Define a custom {{KEY}} template variable (repeatable)
      --render <module>           Path to a JS/MJS/TS file exporting default or named "render":
                                  (filePath, content, branch) => string | Promise<string>
  -m, --message <msg>             Commit message for updated branches
                                  (default: "chore: render deployment templates") [env: COMMIT_MESSAGE]

Execution & Reporting Options:
  -c, --concurrency <n>           Max concurrent branch workers (default: 8) [env: CONCURRENCY]
      --push-concurrency <n>      Max concurrent per-branch git pushes (default: 4)
                                  [env: PUSH_CONCURRENCY]
      --report <path>             Path for JSON report output (default: "./branch-report.json")
                                  [env: REPORT_PATH]
      --no-report                 Print summary to stdout/stderr without writing a JSON file
      --dry-run                   Render and report changes without writing Git objects, updating
                                  refs, or pushing [env: DRY_RUN=true]

General Options:
  -h, --help                      Show this help message and exit
  -v, -V, --version               Print installed gitbatch version and exit

Template Rendering:
  Without --render, target files use built-in {{KEY}} substitution:
    - {{BRANCH}}     Current branch name
    - {{IMAGE_TAG}}  Value from --tag / IMAGE_TAG (defaults to "latest")
    - {{KEY}}        Any variable passed via --var KEY=VALUE
  Unrecognized {{...}} placeholders are left unchanged. Only regular file blobs (mode 100644
  or 100755) are processed; symlinks and missing files mark the branch "invalid".

Report & Branch Statuses:
  Each processed branch is recorded in the JSON report with one of four statuses:
    - updated    Target files changed, committed, and pushed (or previewed in --dry-run)
    - unchanged  Target files matched all requirements with no diff after rendering
    - invalid    Skipped during validation (missing required file or unreadable ref)
    - failed     Errored during read, render, commit, or push (other branches still continue)

Cache Subcommands:
  gitbatch cache list [--cache-dir <dir>]
  gitbatch cache remove [--repo=<url> | <url>] [--cache-dir <dir>]
  gitbatch cache prune [--cache-ttl <hours>] [--cache-dir <dir>]
  gitbatch cache clear [--cache-dir <dir>]
  Run "gitbatch cache --help" for details on cache commands.

Exit Codes:
  0  Completed with zero branch failures (invalid/unchanged branches do not fail the run)
  1  Completed with one or more failed branches, or aborted by a repo-level error
  2  Invalid CLI usage, flag syntax, or unknown subcommand

Environment Notes:
  - Non-interactive Git auth is enforced by default (GIT_TERMINAL_PROMPT=0); configure SSH keys,
    a credential helper, or a token URL when targeting private GitHub repos.
  - Credentials embedded in URLs are scrubbed (https://***@...) in logs and error output.

Examples:
  # Dry-run updates on UAT-HELM* branches from a remote GitHub repo
  gitbatch --repo=https://github.com/org/repo.git --tag=v1.2.3 --dry-run

  # Update release branches using repeatable --file and --var flags
  gitbatch -r git@github.com:org/repo.git -b "^release/.*" -f .env -f helm/values.yaml --var ENV=prod -t 2.1.0

  # Ephemeral clone in CI (deleted automatically on success or failure)
  gitbatch --repo=https://github.com/org/repo.git --no-cache --tag=v1.2.3 --report=./out/report.json

  # Run custom transformation logic via a local renderer script
  gitbatch --repo=https://github.com/org/repo.git --render=./scripts/render.mjs --no-report

  # Operate directly on an existing local bare repository
  gitbatch --dir=./repo.git --branch="^UAT-.*" --tag=latest
`;
}

async function loadCustomRenderer(modulePath: string): Promise<RenderFn> {
    const mod = (await import(pathToFileURL(modulePath).href)) as {
        default?: unknown;
        render?: unknown;
    };
    const fn = typeof mod.default === "function" ? mod.default : mod.render;
    if (typeof fn !== "function") {
        throw new Error(
            `Custom renderer module must export a default or named "render" function: ${modulePath}`,
        );
    }
    return fn as RenderFn;
}

async function handleCacheSubcommand(argv: string[]): Promise<number> {
    const subcommand = argv[0];
    if (!subcommand || subcommand === "-h" || subcommand === "--help") {
        console.log(formatCacheHelp());
        return 0;
    }

    let opts: CliOptions;
    try {
        opts = parseCliArgs(argv.slice(1), { strict: true });
    } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
    }

    if (opts.help) {
        console.log(formatCacheHelp());
        return 0;
    }

    const cacheDir = opts.cacheDir ?? getDefaultCacheDir();

    if (subcommand === "list") {
        const entries = await listCachedRepos(cacheDir);
        if (entries.length === 0) {
            console.log(`No cached repositories in ${cacheDir}`);
            return 0;
        }
        for (const entry of entries) {
            const lockTag = entry.locked ? " [locked]" : "";
            const remote = entry.remoteUrl ?? "unknown remote";
            console.log(
                `${entry.name}  ${remote}  (${entry.modifiedAt.toISOString()})${lockTag}`,
            );
        }
        return 0;
    }

    if (subcommand === "remove" || subcommand === "rm") {
        const target = opts.repoUrl ?? opts.positionals[0];
        if (!target) {
            throw new CliUsageError(
                'Missing repository URL (use "gitbatch cache remove --repo=<url>")',
            );
        }
        const removed = await removeCachedRepo(target, cacheDir);
        console.log(
            removed
                ? `Removed cached repository for ${redactUrlSecrets(target)}`
                : `No cached repository found for ${redactUrlSecrets(target)}`,
        );
        return 0;
    }

    if (subcommand === "prune") {
        const maxAgeMs = opts.cacheMaxAgeMs ?? 24 * 60 * 60 * 1000;
        const removed = await pruneStaleCache(cacheDir, maxAgeMs);
        console.log(`Pruned ${removed.length} stale cached repository entries from ${cacheDir}`);
        return 0;
    }

    if (subcommand === "clear") {
        const removed = await clearCache(cacheDir);
        console.log(`Cleared ${removed.length} cached repository entries from ${cacheDir}`);
        return 0;
    }

    throw new CliUsageError(
        `Unknown cache subcommand "${subcommand}" (expected: list, remove, prune, clear)`,
    );
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
    try {
        if (argv[0] === "help") {
            console.log(argv[1] === "cache" ? formatCacheHelp() : formatHelp());
            return 0;
        }

        if (argv[0] === "cache") {
            return await handleCacheSubcommand(argv.slice(1));
        }

        let opts: CliOptions;
        try {
            opts = parseCliArgs(argv, { strict: true });
        } catch (err) {
            throw new CliUsageError(err instanceof Error ? err.message : String(err));
        }

        if (opts.help) {
            console.log(formatHelp());
            return 0;
        }

        if (opts.version) {
            console.log(`gitbatch v${getPackageVersion()}`);
            return 0;
        }

        if (opts.positionals.length > 0) {
            throw new CliUsageError(
                `Unexpected argument "${opts.positionals[0]}" (run "gitbatch --help" for usage)`,
            );
        }

        const overrides: Partial<PipelineContext> = {};
        if (opts.renderModulePath) {
            overrides.render = await loadCustomRenderer(opts.renderModulePath);
        }

        const ctx = createDefaultContext(overrides, opts);
        const branchPattern = ctx.branchPattern ?? "^UAT-HELM.*";

        const result = await pipeline(
            proxyConsole,
            prepareRepo,
            isGitRepo,
            sync,
            getBranches,
            sanitize,
            tap,
            filterBranches(branchPattern),
            tap,
            validateFile(ctx.targetFiles),
            tap,
            processBranches,
            report,
            cleanupRepo,
        )(ctx);

        return result.results.some((r) => r.status === "failed") ? 1 : 0;
    } catch (err) {
        const message = redactUrlSecrets(err instanceof Error ? err.message : String(err));
        if (err instanceof CliUsageError) {
            console.error(`Usage error: ${message}`);
            return 2;
        }
        console.error(`Pipeline aborted: ${message}`);
        return 1;
    }
}
