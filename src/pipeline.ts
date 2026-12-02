import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

export type BranchStatus = "updated" | "unchanged" | "invalid" | "failed";

export interface BranchResult {
    branch: string;
    status: BranchStatus;
    oldSha: string | null;
    newSha: string | null;
    files: string[];
    error: string | null;
    durationMs: number;
}

export type RenderFn = (
    filePath: string,
    content: string,
    branch: string,
) => string | Promise<string>;

export interface CatFileBatch {
    readObject: (sha: string) => Promise<Buffer>;
    close: () => Promise<void>;
}

export interface TreeEntry {
    mode: string;
    sha: string;
}

export interface ResolvedBranch {
    oldSha: string;
    oldTreeSha: string;
    treeEntries: Map<string, TreeEntry>;
}

export type CleanupTask = () => Promise<void>;

export interface PipelineContext {
    repoDir: string;
    repoUrl?: string;
    cacheDir?: string;
    cache?: boolean;
    fresh?: boolean;
    removeAfter?: boolean;
    cacheMaxAgeMs?: number;
    repoPrepared?: boolean;
    justCloned?: boolean;
    cleanupTasks?: CleanupTask[];
    remote?: string;
    branchPattern?: string;
    commitMessage: string;
    reportPath: string;
    skipReport?: boolean;
    targetFiles: string[];
    render: RenderFn;
    concurrency?: number;
    pushConcurrency?: number;
    dryRun?: boolean;
    branches: string[];
    results: BranchResult[];
    catFile?: CatFileBatch;
    resolvedBranches?: Map<string, ResolvedBranch>;
}

export interface BranchContext {
    repoDir: string;
    remote: string;
    branch: string;
    commitMessage: string;
    targetFiles: string[];
    render: RenderFn;
    dryRun: boolean;
    catFile: CatFileBatch;
    pushLimit?: <R>(fn: () => Promise<R>) => Promise<R>;
    oldSha: string | null;
    oldTreeSha: string | null;
    newSha: string | null;
    treeEntries: Map<string, TreeEntry>;
    fileContents: Map<string, string>;
    renderedFiles: Map<string, string>;
    status: BranchStatus;
}

export type Step<T> = (ctx: T) => Promise<T>;

export interface CliOptions {
    help?: boolean;
    version?: boolean;
    repoUrl?: string;
    repoDir?: string;
    remote?: string;
    branchPattern?: string;
    targetFiles?: string[];
    templateVars?: Record<string, string>;
    renderModulePath?: string;
    commitMessage?: string;
    reportPath?: string;
    skipReport?: boolean;
    concurrency?: number;
    pushConcurrency?: number;
    cacheDir?: string;
    cache?: boolean;
    fresh?: boolean;
    removeAfter?: boolean;
    cacheMaxAgeMs?: number;
    dryRun?: boolean;
    positionals: string[];
}

export interface ParseCliConfig {
    strict?: boolean;
}

function readFlagValue(
    argv: string[],
    index: number,
    flagName: string,
    matchedFlag: string,
): { value: string; nextIndex: number } {
    const arg = argv[index]!;
    if (arg.startsWith(`${matchedFlag}=`)) {
        const value = arg.slice(matchedFlag.length + 1).trim();
        if (!value) {
            throw new Error(`Invalid ${flagName} flag: expected a non-empty value`);
        }
        return { value, nextIndex: index };
    }

    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
        throw new Error(`Invalid ${flagName} flag: missing value`);
    }
    const trimmed = next.trim();
    if (!trimmed) {
        throw new Error(`Invalid ${flagName} flag: expected a non-empty value`);
    }
    return { value: trimmed, nextIndex: index + 1 };
}

function matchValueFlag(arg: string, names: readonly string[]): string | null {
    for (const name of names) {
        if (arg === name || (name.startsWith("--") && arg.startsWith(`${name}=`))) {
            return name;
        }
    }
    return null;
}

export function parseCliArgs(
    argv: string[] = process.argv.slice(2),
    config: ParseCliConfig = {},
): CliOptions {
    const opts: CliOptions = { positionals: [] };
    const strict = Boolean(config.strict);
    const files: string[] = [];
    const vars: Record<string, string> = {};

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]!;

        if (arg === "-h" || arg === "--help") {
            opts.help = true;
            continue;
        }
        if (arg === "-v" || arg === "-V" || arg === "--version") {
            opts.version = true;
            continue;
        }
        if (arg === "--no-cache") {
            opts.cache = false;
            continue;
        }
        if (arg === "--fresh") {
            opts.fresh = true;
            continue;
        }
        if (arg === "--remove-after") {
            opts.removeAfter = true;
            continue;
        }
        if (arg === "--dry-run") {
            opts.dryRun = true;
            continue;
        }
        if (arg === "--no-report") {
            opts.skipReport = true;
            continue;
        }

        let matched: string | null;

        if ((matched = matchValueFlag(arg, ["--repo", "-r"]))) {
            const parsed = readFlagValue(argv, i, "--repo", matched);
            opts.repoUrl = parsed.value;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--dir", "--repo-dir", "-d"]))) {
            const parsed = readFlagValue(argv, i, "--dir", matched);
            opts.repoDir = resolve(parsed.value);
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--remote", "-R"]))) {
            const parsed = readFlagValue(argv, i, "--remote", matched);
            opts.remote = parsed.value;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--branch", "--pattern", "-b"]))) {
            const parsed = readFlagValue(argv, i, "--branch", matched);
            opts.branchPattern = parsed.value;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--file", "-f"]))) {
            const parsed = readFlagValue(argv, i, "--file", matched);
            files.push(parsed.value);
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--files"]))) {
            const parsed = readFlagValue(argv, i, "--files", matched);
            for (const part of parsed.value.split(",").map((s) => s.trim()).filter(Boolean)) {
                files.push(part);
            }
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--var"]))) {
            const parsed = readFlagValue(argv, i, "--var", matched);
            const eqIdx = parsed.value.indexOf("=");
            if (eqIdx <= 0) {
                throw new Error(`Invalid --var flag: expected KEY=VALUE, got "${parsed.value}"`);
            }
            const key = parsed.value.slice(0, eqIdx).trim();
            const val = parsed.value.slice(eqIdx + 1);
            if (!key) {
                throw new Error(`Invalid --var flag: empty key in "${parsed.value}"`);
            }
            vars[key] = val;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--tag", "--image-tag", "-t"]))) {
            const parsed = readFlagValue(argv, i, "--tag", matched);
            vars.IMAGE_TAG = parsed.value;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--render"]))) {
            const parsed = readFlagValue(argv, i, "--render", matched);
            opts.renderModulePath = resolve(parsed.value);
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--message", "-m"]))) {
            const parsed = readFlagValue(argv, i, "--message", matched);
            opts.commitMessage = parsed.value;
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--report"]))) {
            const parsed = readFlagValue(argv, i, "--report", matched);
            opts.reportPath = resolve(parsed.value);
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--concurrency", "-c"]))) {
            const parsed = readFlagValue(argv, i, "--concurrency", matched);
            opts.concurrency = parsePositiveInt(parsed.value, 8, "--concurrency");
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--push-concurrency"]))) {
            const parsed = readFlagValue(argv, i, "--push-concurrency", matched);
            opts.pushConcurrency = parsePositiveInt(parsed.value, 4, "--push-concurrency");
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--cache-dir"]))) {
            const parsed = readFlagValue(argv, i, "--cache-dir", matched);
            opts.cacheDir = resolve(parsed.value);
            i = parsed.nextIndex;
        } else if ((matched = matchValueFlag(arg, ["--cache-ttl"]))) {
            const parsed = readFlagValue(argv, i, "--cache-ttl", matched);
            opts.cacheMaxAgeMs = parseOptionalPositiveHoursMs(parsed.value, "--cache-ttl");
            i = parsed.nextIndex;
        } else if (arg.startsWith("-")) {
            if (strict) {
                throw new Error(`Unknown option: ${arg} (run "gitbatch --help" for usage)`);
            }
        } else {
            opts.positionals.push(arg);
        }
    }

    if (files.length > 0) {
        opts.targetFiles = files;
    }
    if (Object.keys(vars).length > 0) {
        opts.templateVars = vars;
    }

    return opts;
}

export function createTemplateRenderer(extraVars: Record<string, string> = {}): RenderFn {
    return (_filePath, content, branch) => {
        const vars: Record<string, string> = {
            IMAGE_TAG: process.env.IMAGE_TAG ?? "latest",
            ...extraVars,
            BRANCH: branch,
        };

        return content.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
            Object.hasOwn(vars, key) ? (vars[key] ?? match) : match,
        );
    };
}

export const defaultRenderTemplate: RenderFn = createTemplateRenderer();

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid ${name}: expected a positive integer, got "${raw}"`);
    }
    return parsed;
}

function parseOptionalPositiveHoursMs(raw: string | undefined, name: string): number | undefined {
    if (raw === undefined || raw.trim() === "") return undefined;
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours <= 0) {
        throw new Error(`Invalid ${name}: expected a positive number of hours, got "${raw}"`);
    }
    return Math.round(hours * 60 * 60 * 1000);
}

export function createDefaultContext(
    overrides: Partial<PipelineContext> = {},
    cliOptions?: CliOptions,
): PipelineContext {
    const cli = cliOptions ?? parseCliArgs();
    const envRepoUrl = process.env.REPO_URL?.trim() || undefined;
    const envCacheDir = process.env.CACHE_DIR?.trim() ? resolve(process.env.CACHE_DIR) : undefined;
    const envTargetFiles = process.env.TARGET_FILES
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    const base: PipelineContext = {
        repoDir: cli.repoDir ?? resolve(process.env.REPO_DIR ?? "./repo.git"),
        repoUrl: cli.repoUrl ?? envRepoUrl,
        cacheDir: cli.cacheDir ?? envCacheDir,
        cache: cli.cache ?? process.env.NO_CACHE !== "true",
        fresh: cli.fresh ?? process.env.FRESH_CLONE === "true",
        removeAfter: cli.removeAfter ?? process.env.REMOVE_AFTER === "true",
        cacheMaxAgeMs:
            cli.cacheMaxAgeMs ??
            parseOptionalPositiveHoursMs(process.env.CACHE_TTL_HOURS, "CACHE_TTL_HOURS"),
        cleanupTasks: [],
        remote: cli.remote ?? process.env.GIT_REMOTE ?? "origin",
        branchPattern: cli.branchPattern ?? process.env.BRANCH_PATTERN ?? "^UAT-HELM.*",
        commitMessage:
            cli.commitMessage ??
            process.env.COMMIT_MESSAGE ??
            "chore: render deployment templates",
        reportPath: cli.reportPath ?? resolve(process.env.REPORT_PATH ?? "./branch-report.json"),
        skipReport: cli.skipReport ?? false,
        targetFiles:
            cli.targetFiles ??
            (envTargetFiles && envTargetFiles.length > 0 ? envTargetFiles : [".env", "Jenkinsfile"]),
        render: cli.templateVars
            ? createTemplateRenderer(cli.templateVars)
            : defaultRenderTemplate,
        concurrency:
            cli.concurrency ?? parsePositiveInt(process.env.CONCURRENCY, 8, "CONCURRENCY"),
        pushConcurrency:
            cli.pushConcurrency ??
            parsePositiveInt(process.env.PUSH_CONCURRENCY, 4, "PUSH_CONCURRENCY"),
        dryRun: cli.dryRun ?? process.env.DRY_RUN === "true",
        branches: [],
        results: [],
    };

    return {
        ...base,
        ...overrides,
        cleanupTasks: overrides.cleanupTasks ?? base.cleanupTasks,
        branches: overrides.branches ?? base.branches,
        results: overrides.results ?? base.results,
        targetFiles: overrides.targetFiles ?? base.targetFiles,
    };
}

export async function runCleanupTasks(tasks: CleanupTask[] | undefined): Promise<void> {
    if (!tasks || tasks.length === 0) return;

    const pending = tasks.splice(0, tasks.length).reverse();
    const errors: unknown[] = [];

    for (const task of pending) {
        try {
            await task();
        } catch (err) {
            errors.push(err);
        }
    }

    if (errors.length > 0) {
        const message = errors
            .map((err) => (err instanceof Error ? err.message : String(err)))
            .join("; ");
        throw new Error(`Cleanup failed: ${message}`);
    }
}

const insideOuterPipeline = new AsyncLocalStorage<boolean>();

export function pipeline(
    ...steps: Step<PipelineContext>[]
): (initialCtx?: PipelineContext) => Promise<PipelineContext>;
export function pipeline<T>(...steps: Step<T>[]): Step<T>;
export function pipeline<T>(
    ...steps: Step<T>[]
): (initialCtx?: T) => Promise<T> {
    return async (initialCtx?: T): Promise<T> => {
        const runSteps = async (): Promise<T> => {
            let ctx = initialCtx ?? (createDefaultContext() as unknown as T);
            const isTopLevelScope = !insideOuterPipeline.getStore();

            if (!isTopLevelScope) {
                for (const step of steps) {
                    ctx = await step(ctx);
                }
                return ctx;
            }

            return insideOuterPipeline.run(true, async () => {
                let latestCtx = ctx;
                let hasPrimaryErr = false;

                try {
                    for (const step of steps) {
                        latestCtx = await step(latestCtx);
                    }
                    return latestCtx;
                } catch (err) {
                    hasPrimaryErr = true;
                    throw err;
                } finally {
                    const maybePipelineCtx = latestCtx as unknown as Partial<PipelineContext>;
                    try {
                        await runCleanupTasks(maybePipelineCtx.cleanupTasks);
                    } catch (cleanupErr) {
                        if (!hasPrimaryErr) {
                            throw cleanupErr;
                        }
                        console.error(
                            "Cleanup failed after pipeline error:",
                            cleanupErr instanceof Error ? cleanupErr.message : cleanupErr,
                        );
                    }
                }
            });
        };

        return runSteps();
    };
}
