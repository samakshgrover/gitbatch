import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import pLimit from "p-limit";
import {
    buildTreeWithTempIndex,
    commitTree,
    createCatFileBatch,
    execGit,
    hashObject,
    lsTree,
    revParse,
    updateRef,
} from "./git.ts";
import {
    pipeline,
    runCleanupTasks,
    type BranchContext,
    type BranchResult,
    type PipelineContext,
    type ResolvedBranch,
    type Step,
} from "./pipeline.ts";
import { prepareManagedRepo } from "./repo.ts";

let consoleProxied = false;

export const proxyConsole: Step<PipelineContext> = async (ctx) => {
    if (!consoleProxied) {
        consoleProxied = true;
        const origLog = console.log.bind(console);
        const origWarn = console.warn.bind(console);
        const origErr = console.error.bind(console);
        console.log = (...args: unknown[]) => origLog(`[${new Date().toISOString()}] ${format(...args)}`);
        console.warn = (...args: unknown[]) => origWarn(`[${new Date().toISOString()}] ${format(...args)}`);
        console.error = (...args: unknown[]) => origErr(`[${new Date().toISOString()}] ${format(...args)}`);
    }
    return { ...ctx };
};

export const prepareRepo: Step<PipelineContext> = async (ctx) => prepareManagedRepo(ctx);

export const cleanupRepo: Step<PipelineContext> = async (ctx) => {
    await runCleanupTasks(ctx.cleanupTasks);
    return { ...ctx };
};

export const isGitRepo: Step<PipelineContext> = async (ctx) => {
    const current = ctx.repoUrl && !ctx.repoPrepared ? await prepareManagedRepo(ctx) : ctx;

    let info: Stats;
    try {
        info = await stat(current.repoDir);
    } catch {
        throw new Error(`Repository directory does not exist: ${current.repoDir}`);
    }
    if (!info.isDirectory()) {
        throw new Error(`Repository path is not a directory: ${current.repoDir}`);
    }

    const out = await execGit(current.repoDir, ["rev-parse", "--is-bare-repository"]);
    if (out.trim() !== "true") {
        throw new Error(`Expected bare git repository at ${current.repoDir}`);
    }
    return { ...current };
};

export const sync: Step<PipelineContext> = async (ctx) => {
    if (ctx.justCloned) {
        return { ...ctx, justCloned: false };
    }
    const remote = ctx.remote ?? "origin";
    await execGit(ctx.repoDir, ["fetch", "--prune", remote, "+refs/heads/*:refs/heads/*"]);
    return { ...ctx };
};

export const getBranches: Step<PipelineContext> = async (ctx) => {
    const out = await execGit(ctx.repoDir, [
        "for-each-ref",
        "--format=%(refname:lstrip=2)",
        "refs/heads",
    ]);
    const branches = out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    return { ...ctx, branches };
};

export const sanitize: Step<PipelineContext> = async (ctx) => {
    const unique = Array.from(
        new Set(
            ctx.branches
                .map((b) => b.trim())
                .filter((b) => b.length > 0 && b !== "HEAD"),
        ),
    );
    return { ...ctx, branches: unique };
};

export const tap: Step<PipelineContext> = async (ctx) => {
    console.log(`Branches in pipeline: ${ctx.branches.length}`);
    return { ...ctx };
};

export const filterBranches =
    (pattern: string | RegExp): Step<PipelineContext> =>
        async (ctx) => {
            const regex =
                pattern instanceof RegExp
                    ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
                    : new RegExp(pattern);
            return {
                ...ctx,
                branches: ctx.branches.filter((branch) => regex.test(branch)),
            };
        };

export const validateFile =
    (requiredFiles: string[]): Step<PipelineContext> =>
        async (ctx) => {
            const normalizedFiles = Array.from(
                new Set(
                    requiredFiles
                        .map((file) => file.replace(/^\.\//, ""))
                        .filter((file) => file.length > 0),
                ),
            );

            const limit = pLimit(ctx.concurrency ?? 8);
            const resolvedBranches = new Map<string, ResolvedBranch>(
                ctx.resolvedBranches ?? [],
            );

            type ValidationOutcome =
                | { ok: true; branch: string; resolved: ResolvedBranch }
                | { ok: false; result: BranchResult };

            const outcomes = await Promise.all(
                ctx.branches.map((branch) =>
                    limit(async (): Promise<ValidationOutcome> => {
                        const start = Date.now();
                        let oldSha: string | null = null;
                        try {
                            oldSha = await revParse(ctx.repoDir, `refs/heads/${branch}`);
                            const oldTreeSha = await revParse(
                                ctx.repoDir,
                                `refs/heads/${branch}^{tree}`,
                            );
                            const entries = await lsTree(ctx.repoDir, oldTreeSha, normalizedFiles);
                            const missing = normalizedFiles.filter((file) => !entries.has(file));

                            if (missing.length > 0) {
                                return {
                                    ok: false,
                                    result: {
                                        branch,
                                        status: "invalid",
                                        oldSha,
                                        newSha: null,
                                        files: [],
                                        error: `Missing required files: ${missing.join(", ")}`,
                                        durationMs: Date.now() - start,
                                    },
                                };
                            }

                            return {
                                ok: true,
                                branch,
                                resolved: { oldSha, oldTreeSha, treeEntries: entries },
                            };
                        } catch (err) {
                            return {
                                ok: false,
                                result: {
                                    branch,
                                    status: "invalid",
                                    oldSha,
                                    newSha: null,
                                    files: [],
                                    error: err instanceof Error ? err.message : String(err),
                                    durationMs: Date.now() - start,
                                },
                            };
                        }
                    }),
                ),
            );

            const validBranches: string[] = [];
            const invalidResults: BranchResult[] = [];
            for (const outcome of outcomes) {
                if (outcome.ok) {
                    validBranches.push(outcome.branch);
                    resolvedBranches.set(outcome.branch, outcome.resolved);
                } else {
                    invalidResults.push(outcome.result);
                }
            }

            return {
                ...ctx,
                targetFiles: normalizedFiles.length > 0 ? normalizedFiles : ctx.targetFiles,
                branches: validBranches,
                results: [...ctx.results, ...invalidResults],
                resolvedBranches,
            };
        };

const resolveBranchRefs: Step<BranchContext> = async (ctx) => {
    const allTargetsResolved = ctx.targetFiles.every((file) =>
        ctx.treeEntries.has(file.replace(/^\.\//, "")),
    );
    if (ctx.oldSha && ctx.oldTreeSha && allTargetsResolved) {
        return ctx;
    }

    const oldSha = await revParse(ctx.repoDir, `refs/heads/${ctx.branch}`);
    const oldTreeSha = await revParse(ctx.repoDir, `refs/heads/${ctx.branch}^{tree}`);
    const treeEntries = await lsTree(ctx.repoDir, oldTreeSha, ctx.targetFiles);
    return { ...ctx, oldSha, oldTreeSha, treeEntries };
};

const readBranchFiles: Step<BranchContext> = async (ctx) => {
    const fileContents = new Map<string, string>();
    for (const [filePath, entry] of ctx.treeEntries) {
        const raw = await ctx.catFile.readObject(entry.sha);
        fileContents.set(filePath, raw.toString("utf8"));
    }
    return { ...ctx, fileContents };
};

const renderBranchTemplates: Step<BranchContext> = async (ctx) => {
    const renderedFiles = new Map<string, string>();
    for (const [filePath, original] of ctx.fileContents) {
        const rendered = await ctx.render(filePath, original, ctx.branch);
        if (rendered !== original) {
            renderedFiles.set(filePath, rendered);
        }
    }
    return { ...ctx, renderedFiles };
};

const commitAndUpdateRef: Step<BranchContext> = async (ctx) => {
    const { oldSha, oldTreeSha } = ctx;
    if (!oldSha || !oldTreeSha) {
        throw new Error(`Missing resolved refs for branch ${ctx.branch}`);
    }

    if (ctx.renderedFiles.size === 0) {
        return { ...ctx, newSha: oldSha, status: "unchanged" };
    }

    if (ctx.dryRun) {
        return { ...ctx, newSha: null, status: "updated" };
    }

    const updates: Array<{ path: string; mode: string; sha: string }> = [];
    for (const [filePath, content] of ctx.renderedFiles) {
        const blobSha = await hashObject(ctx.repoDir, content);
        const mode = ctx.treeEntries.get(filePath)?.mode ?? "100644";
        updates.push({ path: filePath, mode, sha: blobSha });
    }

    // Isolate temp index per branch execution; cap sanitized name to avoid ENAMETOOLONG.
    const safeName = ctx.branch.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
    const indexPath = join(tmpdir(), `idx-${safeName}-${randomUUID()}`);

    let newTreeSha: string;
    try {
        newTreeSha = await buildTreeWithTempIndex(
            ctx.repoDir,
            indexPath,
            oldTreeSha,
            updates,
        );
    } finally {
        await rm(indexPath, { force: true });
    }

    if (newTreeSha === oldTreeSha) {
        return { ...ctx, newSha: oldSha, status: "unchanged" };
    }

    const newSha = await commitTree(
        ctx.repoDir,
        newTreeSha,
        oldSha,
        ctx.commitMessage,
    );

    const pushAndUpdate = async (): Promise<void> => {
        if (ctx.remote !== "") {
            await execGit(ctx.repoDir, [
                "push",
                ctx.remote,
                `${newSha}:refs/heads/${ctx.branch}`,
            ]);
        }
        await updateRef(ctx.repoDir, ctx.branch, newSha, oldSha);
    };

    await (ctx.pushLimit ? ctx.pushLimit(pushAndUpdate) : pushAndUpdate());

    return { ...ctx, newSha, status: "updated" };
};

export const processBranch: Step<BranchContext> = pipeline(
    resolveBranchRefs,
    readBranchFiles,
    renderBranchTemplates,
    commitAndUpdateRef,
);

export const forEachBranch =
    (branchStep: Step<BranchContext>): Step<PipelineContext> =>
        async (ctx) => {
            const limit = pLimit(ctx.concurrency ?? 8);
            const pushLimit = pLimit(ctx.pushConcurrency ?? 4);
            const catFile = ctx.catFile ?? createCatFileBatch(ctx.repoDir);
            const ownsCatFile = !ctx.catFile;

            let branchResults: BranchResult[];
            try {
                branchResults = await Promise.all(
                    ctx.branches.map((branch) =>
                        limit(async (): Promise<BranchResult> => {
                            const start = Date.now();
                            const preResolved = ctx.resolvedBranches?.get(branch);
                            const initialBranchCtx: BranchContext = {
                                repoDir: ctx.repoDir,
                                remote: ctx.remote ?? "origin",
                                branch,
                                commitMessage: ctx.commitMessage,
                                targetFiles: ctx.targetFiles,
                                render: ctx.render,
                                dryRun: Boolean(ctx.dryRun),
                                catFile,
                                pushLimit: <R>(fn: () => Promise<R>) => pushLimit(fn),
                                oldSha: preResolved?.oldSha ?? null,
                                oldTreeSha: preResolved?.oldTreeSha ?? null,
                                newSha: null,
                                treeEntries: preResolved
                                    ? new Map(preResolved.treeEntries)
                                    : new Map(),
                                fileContents: new Map(),
                                renderedFiles: new Map(),
                                status: "unchanged",
                            };

                            try {
                                const done = await branchStep(initialBranchCtx);
                                return {
                                    branch,
                                    status: done.status,
                                    oldSha: done.oldSha,
                                    newSha: done.newSha,
                                    files: Array.from(done.renderedFiles.keys()),
                                    error: null,
                                    durationMs: Date.now() - start,
                                };
                            } catch (err) {
                                return {
                                    branch,
                                    status: "failed",
                                    oldSha: initialBranchCtx.oldSha,
                                    newSha: null,
                                    files: [],
                                    error: err instanceof Error ? err.message : String(err),
                                    durationMs: Date.now() - start,
                                };
                            }
                        }),
                    ),
                );
            } finally {
                if (ownsCatFile) {
                    await catFile.close();
                }
            }

            return {
                ...ctx,
                results: [...ctx.results, ...branchResults],
            };
        };

export const processBranches: Step<PipelineContext> = forEachBranch(processBranch);
