import { createHash, randomUUID } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    open,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    utimes,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
    cloneBareRepo,
    ensureCommitIdentity,
    ensureRemote,
    getRemoteUrl,
    isValidBareRepo,
    redactUrlSecrets,
} from "./git.ts";
import type { CleanupTask, PipelineContext } from "./pipeline.ts";

interface LockMetadata {
    pid: number;
    createdAt: number;
}

export function getDefaultCacheDir(): string {
    const xdgCache = process.env.XDG_CACHE_HOME?.trim();
    const base = xdgCache ? resolve(xdgCache) : join(homedir(), ".cache");
    return join(base, "gitbatch");
}

export function normalizeRepoUrlForCacheKey(repoUrl: string): string {
    const trimmed = repoUrl.trim();

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            parsed.username = "";
            parsed.password = "";
            const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
            return `${parsed.protocol}//${parsed.host}${cleanPath}`;
        } catch {
            // Fall through to generic normalization.
        }
    }

    if (/^[^/\s]+@[^:\s]+:.+$/.test(trimmed)) {
        return trimmed.replace(/\/+$/, "").replace(/\.git$/, "");
    }

    return resolve(trimmed).replace(/\/+$/, "");
}

export function getCachedRepoPath(
    repoUrl: string,
    cacheDir: string = getDefaultCacheDir(),
): string {
    const normalized = normalizeRepoUrlForCacheKey(repoUrl);
    const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);

    const parts = normalized.split(/[/:]/).filter(Boolean);
    const tail = parts.slice(-2).join("-") || basename(normalized) || "repo";
    const slug = tail
        .replace(/\.git$/, "")
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .replace(/-+/g, "-")
        .slice(0, 48);

    return join(cacheDir, `${slug}-${hash}.git`);
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

async function isLockHeldByLiveProcess(lockPath: string): Promise<boolean> {
    try {
        const raw = await readFile(lockPath, "utf8");
        const meta = JSON.parse(raw) as Partial<LockMetadata>;
        return typeof meta.pid === "number" && isPidAlive(meta.pid);
    } catch {
        return false;
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function acquireRepoLock(
    lockPath: string,
    timeoutMs: number = 5000,
): Promise<CleanupTask> {
    const deadline = Date.now() + timeoutMs;

    while (true) {
        try {
            const handle = await open(lockPath, "wx");
            try {
                const payload: LockMetadata = {
                    pid: process.pid,
                    createdAt: Date.now(),
                };
                await handle.writeFile(JSON.stringify(payload), "utf8");
            } finally {
                await handle.close();
            }

            return async () => {
                await rm(lockPath, { force: true });
            };
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "EEXIST") throw err;

            const alive = await isLockHeldByLiveProcess(lockPath);
            if (!alive) {
                await rm(lockPath, { force: true });
                continue;
            }

            if (Date.now() >= deadline) {
                throw new Error(
                    `Repository cache is currently locked by another process (${lockPath})`,
                );
            }

            await sleep(100);
        }
    }
}

export interface CachedRepoEntry {
    name: string;
    path: string;
    remoteUrl: string | null;
    modifiedAt: Date;
    locked: boolean;
}

export async function listCachedRepos(
    cacheDir: string = getDefaultCacheDir(),
): Promise<CachedRepoEntry[]> {
    let entries;
    try {
        entries = await readdir(cacheDir, { withFileTypes: true });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }

    const repos: CachedRepoEntry[] = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
        const fullPath = join(cacheDir, entry.name);
        const info = await stat(fullPath).catch(() => null);
        if (!info) continue;

        const remoteUrl = await getRemoteUrl(fullPath, "origin");
        const locked = await isLockHeldByLiveProcess(`${fullPath}.lock`);
        repos.push({
            name: entry.name,
            path: fullPath,
            remoteUrl: remoteUrl ? redactUrlSecrets(remoteUrl) : null,
            modifiedAt: info.mtime,
            locked,
        });
    }

    return repos.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
}

async function sweepCacheEntries(
    cacheDir: string,
    maxAgeMs: number | null,
): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(cacheDir, { withFileTypes: true });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }

    const now = Date.now();
    const removed: string[] = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const fullPath = join(cacheDir, entry.name);
        if (entry.name.startsWith(".tmp-clone-")) {
            const info = await stat(fullPath).catch(() => null);
            const tmpMaxAge = maxAgeMs === null ? 0 : Math.min(maxAgeMs, 60 * 60 * 1000);
            if (info && (maxAgeMs === null || now - info.mtimeMs > tmpMaxAge)) {
                await rm(fullPath, { recursive: true, force: true });
                removed.push(fullPath);
            }
            continue;
        }

        if (!entry.name.endsWith(".git")) continue;

        const lockPath = `${fullPath}.lock`;
        if (await isLockHeldByLiveProcess(lockPath)) continue;

        const info = await stat(fullPath).catch(() => null);
        if (info && (maxAgeMs === null || now - info.mtimeMs > maxAgeMs)) {
            await rm(fullPath, { recursive: true, force: true });
            await rm(lockPath, { force: true });
            removed.push(fullPath);
        }
    }

    return removed;
}

export async function pruneStaleCache(
    cacheDir: string = getDefaultCacheDir(),
    maxAgeMs: number,
): Promise<string[]> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
    return sweepCacheEntries(cacheDir, maxAgeMs);
}

export async function clearCache(
    cacheDir: string = getDefaultCacheDir(),
): Promise<string[]> {
    return sweepCacheEntries(cacheDir, null);
}

export async function removeCachedRepo(
    repoUrl: string,
    cacheDir: string = getDefaultCacheDir(),
): Promise<boolean> {
    const cacheRepoDir = getCachedRepoPath(repoUrl, cacheDir);
    const lockPath = `${cacheRepoDir}.lock`;
    const releaseLock = await acquireRepoLock(lockPath);

    try {
        const exists = await stat(cacheRepoDir)
            .then(() => true)
            .catch(() => false);
        if (!exists) return false;
        await rm(cacheRepoDir, { recursive: true, force: true });
        return true;
    } finally {
        await releaseLock();
    }
}

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await stat(targetPath);
        return true;
    } catch {
        return false;
    }
}

export async function prepareManagedRepo(
    ctx: PipelineContext,
): Promise<PipelineContext> {
    if (!ctx.repoUrl) {
        return { ...ctx, repoPrepared: true };
    }

    const repoUrl = ctx.repoUrl.trim();
    if (!repoUrl || repoUrl.startsWith("-")) {
        throw new Error(`Invalid repository URL: ${JSON.stringify(ctx.repoUrl)}`);
    }

    const remote = ctx.remote ?? "origin";
    const cleanupTasks = ctx.cleanupTasks ?? [];
    const safeUrl = redactUrlSecrets(repoUrl);

    if (ctx.cache === false) {
        const tempParent = await mkdtemp(join(tmpdir(), "gitbatch-repo-"));
        const tempRepoDir = join(tempParent, "repo.git");
        const removeTemp = async () => {
            await rm(tempParent, { recursive: true, force: true });
        };

        try {
            console.log(`Cloning ephemeral bare repository from ${safeUrl}`);
            await cloneBareRepo(tempParent, repoUrl, tempRepoDir);
            if (remote !== "origin") {
                await ensureRemote(tempRepoDir, remote, repoUrl);
            }
            await ensureCommitIdentity(tempRepoDir);
            cleanupTasks.push(removeTemp);
            return {
                ...ctx,
                repoDir: tempRepoDir,
                repoPrepared: true,
                justCloned: true,
                cleanupTasks,
            };
        } catch (err) {
            await removeTemp();
            throw err;
        }
    }

    const cacheDir = ctx.cacheDir ?? getDefaultCacheDir();
    await mkdir(cacheDir, { recursive: true });

    if (ctx.cacheMaxAgeMs && ctx.cacheMaxAgeMs > 0) {
        await pruneStaleCache(cacheDir, ctx.cacheMaxAgeMs);
    }

    const cacheRepoDir = getCachedRepoPath(repoUrl, cacheDir);
    const lockPath = `${cacheRepoDir}.lock`;
    const releaseLock = await acquireRepoLock(lockPath);

    let handedOffToPipelineCleanup = false;
    try {
        cleanupTasks.push(releaseLock);

        if (ctx.fresh && (await pathExists(cacheRepoDir))) {
            console.log(`Removing cached bare repository for fresh clone: ${cacheRepoDir}`);
            await rm(cacheRepoDir, { recursive: true, force: true });
        }

        if (await pathExists(cacheRepoDir)) {
            if (await isValidBareRepo(cacheRepoDir)) {
                await ensureRemote(cacheRepoDir, remote, repoUrl);
                await ensureCommitIdentity(cacheRepoDir);
                const now = new Date();
                await utimes(cacheRepoDir, now, now).catch(() => {});
                console.log(`Using cached bare repository at ${cacheRepoDir} (${safeUrl})`);

                if (ctx.removeAfter) {
                    cleanupTasks.push(() => rm(cacheRepoDir, { recursive: true, force: true }));
                }
                handedOffToPipelineCleanup = true;

                return {
                    ...ctx,
                    repoDir: cacheRepoDir,
                    repoPrepared: true,
                    justCloned: false,
                    cleanupTasks,
                };
            }

            console.warn(`Cached repository is corrupted; removing and re-cloning: ${cacheRepoDir}`);
            await rm(cacheRepoDir, { recursive: true, force: true });
        }

        const stagingDir = join(cacheDir, `.tmp-clone-${randomUUID()}`);
        try {
            console.log(`Cloning bare repository into cache from ${safeUrl}`);
            await cloneBareRepo(cacheDir, repoUrl, stagingDir);
            try {
                await rename(stagingDir, cacheRepoDir);
            } catch (renameErr) {
                if (await isValidBareRepo(cacheRepoDir)) {
                    await rm(stagingDir, { recursive: true, force: true });
                } else {
                    throw renameErr;
                }
            }
        } catch (cloneErr) {
            await rm(stagingDir, { recursive: true, force: true });
            throw cloneErr;
        }

        if (remote !== "origin") {
            await ensureRemote(cacheRepoDir, remote, repoUrl);
        }
        await ensureCommitIdentity(cacheRepoDir);

        if (ctx.removeAfter) {
            cleanupTasks.push(() => rm(cacheRepoDir, { recursive: true, force: true }));
        }
        handedOffToPipelineCleanup = true;

        return {
            ...ctx,
            repoDir: cacheRepoDir,
            repoPrepared: true,
            justCloned: true,
            cleanupTasks,
        };
    } catch (err) {
        if (!handedOffToPipelineCleanup) {
            const idx = cleanupTasks.indexOf(releaseLock);
            if (idx !== -1) cleanupTasks.splice(idx, 1);
            await releaseLock();
        }
        throw err;
    }
}
