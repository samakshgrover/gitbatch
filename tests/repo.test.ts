import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { execGit, redactUrlSecrets } from "../src/git.ts";
import { createDefaultContext, parseCliArgs, pipeline } from "../src/pipeline.ts";
import {
    getCachedRepoPath,
    normalizeRepoUrlForCacheKey,
    pruneStaleCache,
    removeCachedRepo,
} from "../src/repo.ts";
import { isGitRepo, prepareRepo, sync } from "../src/steps.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "gitbatch-repo-test-"));
    tempDirs.push(dir);
    return dir;
}

async function createUpstreamRepo(branches: string[]): Promise<{
    root: string;
    upstreamDir: string;
    workDir: string;
}> {
    const root = await makeTempDir();
    const upstreamDir = join(root, "upstream.git");
    const workDir = join(root, "work");

    await mkdir(upstreamDir);
    await execGit(upstreamDir, ["init", "--bare", "-b", "main"]);

    await mkdir(workDir);
    await execGit(workDir, ["init", "-b", "main"]);
    await execGit(workDir, ["config", "user.name", "Test Bot"]);
    await execGit(workDir, ["config", "user.email", "test@example.com"]);
    await writeFile(join(workDir, "README.md"), "# base\n", "utf8");
    await execGit(workDir, ["add", "."]);
    await execGit(workDir, ["commit", "-m", "initial commit"]);
    await execGit(workDir, ["remote", "add", "origin", upstreamDir]);
    await execGit(workDir, ["push", "-u", "origin", "refs/heads/main:refs/heads/main"]);

    for (const branch of branches) {
        await execGit(workDir, ["checkout", "-B", branch, "main"]);
        await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\nTAG={{IMAGE_TAG}}\n", "utf8");
        await writeFile(join(workDir, "Jenkinsfile"), "pipeline { /* {{BRANCH}} */ }\n", "utf8");
        await execGit(workDir, ["add", "-A"]);
        await execGit(workDir, ["commit", "-m", `seed ${branch}`]);
        await execGit(workDir, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    }

    return { root, upstreamDir, workDir };
}

function runCli(
    args: string[],
    env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, ["src/index.ts", ...args], {
            cwd: resolve(import.meta.dirname, ".."),
            env: { ...process.env, ...env },
            stdio: ["ignore", "pipe", "pipe"],
        });

        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => stdout.push(c));
        child.stderr.on("data", (c: Buffer) => stderr.push(c));
        child.on("error", reject);
        child.on("close", (code) => {
            resolvePromise({
                code,
                stdout: Buffer.concat(stdout).toString("utf8"),
                stderr: Buffer.concat(stderr).toString("utf8"),
            });
        });
    });
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await rm(dir, { recursive: true, force: true });
    }
});

describe("managed repo cloning, caching, and cleanup", () => {
    it("parses --repo flags, normalizes cache keys without secrets, and redacts credentials", () => {
        const parsedEq = parseCliArgs([
            "--repo=https://github.com/org/repo.git",
            "--cache-dir=/tmp/my-cache",
            "--fresh",
            "--no-cache",
            "--remove-after",
            "--dry-run",
        ]);
        assert.equal(parsedEq.repoUrl, "https://github.com/org/repo.git");
        assert.equal(parsedEq.cacheDir, resolve("/tmp/my-cache"));
        assert.equal(parsedEq.fresh, true);
        assert.equal(parsedEq.cache, false);
        assert.equal(parsedEq.removeAfter, true);
        assert.equal(parsedEq.dryRun, true);

        const parsedSpace = parseCliArgs(["--repo", "git@github.com:org/repo.git"]);
        assert.equal(parsedSpace.repoUrl, "git@github.com:org/repo.git");

        assert.throws(() => parseCliArgs(["--repo="]), /expected a non-empty value/);
        assert.throws(() => parseCliArgs(["--repo"]), /missing value/);

        const urlWithTok1 = "https://x-access-token:tok1@github.com/Org/MyRepo.git";
        const urlWithTok2 = "https://x-access-token:tok2@github.com/Org/MyRepo/";
        assert.equal(
            normalizeRepoUrlForCacheKey(urlWithTok1),
            normalizeRepoUrlForCacheKey(urlWithTok2),
        );
        assert.equal(
            getCachedRepoPath(urlWithTok1, "/tmp/cache"),
            getCachedRepoPath(urlWithTok2, "/tmp/cache"),
        );

        assert.equal(
            redactUrlSecrets(`fatal: could not read from ${urlWithTok1}`),
            "fatal: could not read from https://***@github.com/Org/MyRepo.git",
        );
    });

    it("clones via --repo=, caches across runs, syncs new/deleted branches, and recovers from corrupt cache", async () => {
        const { root, upstreamDir, workDir } = await createUpstreamRepo([
            "UAT-HELM-1",
            "UAT-HELM-delete-me",
        ]);
        const cacheDir = join(root, "cache");
        const reportPath = join(root, "report.json");

        // Run 1: initial clone into cache + process branches.
        const run1 = await runCli(
            [`--repo=${upstreamDir}`, `--cache-dir=${cacheDir}`],
            { REPORT_PATH: reportPath, IMAGE_TAG: "v1.0.0" },
        );
        assert.equal(run1.code, 0, run1.stderr);
        assert.match(run1.stdout, /Cloning bare repository into cache/);
        assert.match(run1.stdout, /Summary — updated: 2, unchanged: 0, invalid: 0, failed: 0/);
        assert.equal(
            await execGit(upstreamDir, ["show", "refs/heads/UAT-HELM-1:.env"]),
            "BRANCH=UAT-HELM-1\nTAG=v1.0.0\n",
        );

        const cachedRepoDir = getCachedRepoPath(upstreamDir, cacheDir);
        const cacheStat = await stat(cachedRepoDir);
        assert.equal(cacheStat.isDirectory(), true);

        // Mutate upstream: add UAT-HELM-2 and delete UAT-HELM-delete-me.
        await execGit(workDir, ["checkout", "-B", "UAT-HELM-2", "main"]);
        await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\nTAG={{IMAGE_TAG}}\n", "utf8");
        await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
        await execGit(workDir, ["add", "-A"]);
        await execGit(workDir, ["commit", "-m", "add UAT-HELM-2"]);
        await execGit(workDir, ["push", "origin", "refs/heads/UAT-HELM-2:refs/heads/UAT-HELM-2"]);
        await execGit(workDir, ["push", "origin", ":refs/heads/UAT-HELM-delete-me"]);

        // Run 2: cache hit reuses cached repo, prunes deleted branch, updates UAT-HELM-2.
        const run2 = await runCli(
            [`--repo=${upstreamDir}`, `--cache-dir=${cacheDir}`],
            { REPORT_PATH: reportPath, IMAGE_TAG: "v2.0.0" },
        );
        assert.equal(run2.code, 0, run2.stderr);
        assert.match(run2.stdout, /Using cached bare repository/);
        assert.match(run2.stdout, /Summary — updated: 1, unchanged: 1, invalid: 0, failed: 0/);
        assert.equal(
            await execGit(upstreamDir, ["show", "refs/heads/UAT-HELM-2:.env"]),
            "BRANCH=UAT-HELM-2\nTAG=v2.0.0\n",
        );
        const cachedBranches = await execGit(cachedRepoDir, [
            "for-each-ref",
            "--format=%(refname:lstrip=2)",
            "refs/heads",
        ]);
        assert.equal(cachedBranches.includes("UAT-HELM-delete-me"), false);

        // Corrupt the cached repo and drop a marker file; verify auto-recovery re-clones cleanly.
        await writeFile(join(cachedRepoDir, "HEAD"), "corrupted-head\n", "utf8");
        await writeFile(join(cachedRepoDir, "stale-marker"), "stale", "utf8");

        const run3 = await runCli(
            [`--repo=${upstreamDir}`, `--cache-dir=${cacheDir}`],
            { REPORT_PATH: reportPath, IMAGE_TAG: "v2.0.0" },
        );
        assert.equal(run3.code, 0, run3.stderr);
        assert.match(run3.stderr, /Cached repository is corrupted; removing and re-cloning/);
        assert.match(run3.stdout, /Cloning bare repository into cache/);
        await assert.rejects(() => stat(join(cachedRepoDir, "stale-marker")));
    });

    it("supports --fresh and --remove-after cache lifecycle flags", async () => {
        const { root, upstreamDir } = await createUpstreamRepo(["UAT-HELM-fresh"]);
        const cacheDir = join(root, "cache");
        const reportPath = join(root, "report.json");
        const cachedRepoDir = getCachedRepoPath(upstreamDir, cacheDir);

        const first = await runCli(
            [`--repo=${upstreamDir}`, `--cache-dir=${cacheDir}`],
            { REPORT_PATH: reportPath },
        );
        assert.equal(first.code, 0, first.stderr);
        await writeFile(join(cachedRepoDir, "marker.txt"), "old", "utf8");

        // --fresh deletes old cached clone before re-cloning, then --remove-after removes it on exit.
        const second = await runCli(
            [`--repo=${upstreamDir}`, `--cache-dir=${cacheDir}`, "--fresh", "--remove-after"],
            { REPORT_PATH: reportPath },
        );
        assert.equal(second.code, 0, second.stderr);
        assert.match(second.stdout, /Removing cached bare repository for fresh clone/);
        await assert.rejects(() => stat(cachedRepoDir));
        await assert.rejects(() => stat(`${cachedRepoDir}.lock`));
    });

    it("cleans up ephemeral --no-cache clones even when a pipeline step throws", async () => {
        const { root, upstreamDir } = await createUpstreamRepo(["UAT-HELM-ephem"]);
        const reportPath = join(root, "report.json");

        // Successful CLI --no-cache run updates upstream and cleans up temp repo.
        const cliRun = await runCli(
            [`--repo=${upstreamDir}`, "--no-cache"],
            { REPORT_PATH: reportPath, IMAGE_TAG: "v3.0.0" },
        );
        assert.equal(cliRun.code, 0, cliRun.stderr);
        assert.match(cliRun.stdout, /Cloning ephemeral bare repository/);
        assert.equal(
            await execGit(upstreamDir, ["show", "refs/heads/UAT-HELM-ephem:.env"]),
            "BRANCH=UAT-HELM-ephem\nTAG=v3.0.0\n",
        );

        // Programmatic failure test: even without prepareRepo explicitly listed, isGitRepo clones
        // and pipeline finally cleans up the ephemeral directory when an intermediate step throws.
        let capturedTempRepoDir = "";
        const ctx = createDefaultContext({
            repoUrl: upstreamDir,
            cache: false,
            reportPath,
        });

        await assert.rejects(
            () =>
                pipeline(
                    isGitRepo,
                    sync,
                    async (c) => {
                        capturedTempRepoDir = c.repoDir;
                        assert.equal((await stat(capturedTempRepoDir)).isDirectory(), true);
                        throw new Error("simulated step failure");
                    },
                )(ctx),
            /simulated step failure/,
        );

        assert.ok(capturedTempRepoDir);
        await assert.rejects(() => stat(capturedTempRepoDir));
    });

    it("prunes stale cached repos and supports explicit removeCachedRepo", async () => {
        const { root, upstreamDir } = await createUpstreamRepo(["UAT-HELM-prune"]);
        const cacheDir = join(root, "cache");
        const cachedRepoDir = getCachedRepoPath(upstreamDir, cacheDir);

        const ctx = createDefaultContext({
            repoUrl: upstreamDir,
            cacheDir,
        });
        await pipeline(prepareRepo, isGitRepo)(ctx);

        // Age the cached directory by 2 hours and verify pruneStaleCache removes it with 1h TTL.
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await utimes(cachedRepoDir, twoHoursAgo, twoHoursAgo);

        const pruned = await pruneStaleCache(cacheDir, 60 * 60 * 1000);
        assert.deepEqual(pruned, [cachedRepoDir]);
        assert.deepEqual(await readdir(cacheDir), []);

        // Re-clone and remove via removeCachedRepo.
        await pipeline(prepareRepo, isGitRepo)(createDefaultContext({ repoUrl: upstreamDir, cacheDir }));
        const removed = await removeCachedRepo(upstreamDir, cacheDir);
        assert.equal(removed, true);
        assert.equal(await removeCachedRepo(upstreamDir, cacheDir), false);
    });

    it("redacts URL credentials when a clone fails", async () => {
        const ctx = createDefaultContext({
            repoUrl: "http://ci-user:supersecret999@127.0.0.1:1/org/repo.git",
            cache: false,
        });

        let errMessage = "";
        try {
            await pipeline(prepareRepo)(ctx);
        } catch (err) {
            errMessage = err instanceof Error ? err.message : String(err);
        }

        assert.ok(errMessage.length > 0);
        assert.equal(errMessage.includes("supersecret999"), false);
    });
});
