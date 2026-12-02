import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createCatFileBatch, execGit } from "../src/git.ts";
import { createDefaultContext, pipeline } from "../src/pipeline.ts";
import { report } from "../src/report.ts";
import {
    filterBranches,
    getBranches,
    isGitRepo,
    processBranches,
    sanitize,
    sync,
    tap,
    validateFile,
} from "../src/steps.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "gitbatch-test-"));
    tempDirs.push(dir);
    return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
    return execGit(cwd, args);
}

interface TestRepos {
    root: string;
    upstreamDir: string;
    mirrorDir: string;
    workDir: string;
    reportPath: string;
}

async function createRealRepoPair(
    seedBranch: (workDir: string, branch: string) => Promise<void>,
    branches: string[],
): Promise<TestRepos> {
    const root = await makeTempDir();
    const upstreamDir = join(root, "upstream.git");
    const mirrorDir = join(root, "mirror.git");
    const workDir = join(root, "work");
    const reportPath = join(root, "out", "branch-report.json");

    await mkdir(upstreamDir);
    await git(upstreamDir, ["init", "--bare", "-b", "main"]);

    await mkdir(workDir);
    await git(workDir, ["init", "-b", "main"]);
    await git(workDir, ["config", "user.name", "Test Bot"]);
    await git(workDir, ["config", "user.email", "test@example.com"]);
    await writeFile(join(workDir, "README.md"), "# base\n", "utf8");
    await git(workDir, ["add", "."]);
    await git(workDir, ["commit", "-m", "initial commit"]);
    await git(workDir, ["remote", "add", "origin", upstreamDir]);
    await git(workDir, ["push", "-u", "origin", "refs/heads/main:refs/heads/main"]);

    for (const branch of branches) {
        await git(workDir, ["checkout", "-B", branch, "main"]);
        await seedBranch(workDir, branch);
        await git(workDir, ["add", "-A"]);
        await git(workDir, ["commit", "-m", `seed ${branch}`]);
        await git(workDir, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    }

    await git(root, ["clone", "--bare", upstreamDir, mirrorDir]);
    await git(mirrorDir, ["config", "user.name", "Pipeline Bot"]);
    await git(mirrorDir, ["config", "user.email", "pipeline@example.com"]);

    return { root, upstreamDir, mirrorDir, workDir, reportPath };
}

function runNodeCli(
    args: string[],
    env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, args, {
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

describe("gitbatch real-repo pipeline", () => {
    it("runs zero-argument pipeline()() shape end-to-end against a bare repo and upstream remote", async () => {
        const repos = await createRealRepoPair(
            async (workDir, branch) => {
                await mkdir(join(workDir, "helm"), { recursive: true });
                await writeFile(join(workDir, "helm", "values.yaml"), `name: ${branch}\n`, "utf8");

                if (branch === "UAT-HELM-app1") {
                    await writeFile(
                        join(workDir, ".env"),
                        "BRANCH={{BRANCH}}\nIMAGE_TAG={{IMAGE_TAG}}\n",
                        "utf8",
                    );
                    await writeFile(
                        join(workDir, "Jenkinsfile"),
                        "pipeline { /* {{BRANCH}} {{IMAGE_TAG}} */ }\n",
                        "utf8",
                    );
                    await chmod(join(workDir, "Jenkinsfile"), 0o755);
                } else if (branch === "UAT-HELM-unchanged") {
                    await writeFile(join(workDir, ".env"), "STATIC=true\n", "utf8");
                    await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
                } else if (branch === "UAT-HELM-missing-jenkins") {
                    await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                } else if (branch === "UAT-HELM-symlink") {
                    await writeFile(join(workDir, "real.env"), "BRANCH={{BRANCH}}\n", "utf8");
                    await symlink("real.env", join(workDir, ".env"));
                    await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
                } else if (branch === "UAT-HELM-tag-collision") {
                    await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                    await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
                    await git(workDir, ["tag", "UAT-HELM-tag-collision"]);
                    await git(workDir, ["push", "origin", "refs/tags/UAT-HELM-tag-collision"]);
                } else if (branch === "UAT-HELM/nested-slash") {
                    await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                    await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
                } else if (branch === "feature/UAT-HELM-skip") {
                    await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                    await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
                }
            },
            [
                "UAT-HELM-app1",
                "UAT-HELM-unchanged",
                "UAT-HELM-missing-jenkins",
                "UAT-HELM-symlink",
                "UAT-HELM-tag-collision",
                "UAT-HELM/nested-slash",
                "feature/UAT-HELM-skip",
            ],
        );

        const prevEnv = {
            REPO_DIR: process.env.REPO_DIR,
            REPORT_PATH: process.env.REPORT_PATH,
            IMAGE_TAG: process.env.IMAGE_TAG,
            GIT_DIR: process.env.GIT_DIR,
        };

        process.env.REPO_DIR = repos.mirrorDir;
        process.env.REPORT_PATH = repos.reportPath;
        process.env.IMAGE_TAG = "v2.4.0";
        // Simulate polluted caller git env (e.g. running inside a hook) to prove scrubbing works.
        process.env.GIT_DIR = "/nonexistent/should-be-ignored";

        try {
            const finalCtx = await pipeline(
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

            const byBranch = new Map(finalCtx.results.map((r) => [r.branch, r]));

            assert.equal(byBranch.get("UAT-HELM-app1")?.status, "updated");
            assert.equal(byBranch.get("UAT-HELM-unchanged")?.status, "unchanged");
            assert.equal(byBranch.get("UAT-HELM-missing-jenkins")?.status, "invalid");
            assert.equal(byBranch.get("UAT-HELM-symlink")?.status, "invalid");
            assert.equal(byBranch.get("UAT-HELM-tag-collision")?.status, "updated");
            assert.equal(byBranch.get("UAT-HELM/nested-slash")?.status, "updated");
            assert.equal(byBranch.has("feature/UAT-HELM-skip"), false);
            assert.equal(byBranch.has("main"), false);

            // Verify upstream remote actually received the rendered commits and preserved file modes & sibling files.
            const remoteEnv = await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-app1:.env"]);
            assert.equal(remoteEnv, "BRANCH=UAT-HELM-app1\nIMAGE_TAG=v2.4.0\n");

            const remoteJenkins = await git(repos.upstreamDir, [
                "show",
                "refs/heads/UAT-HELM-app1:Jenkinsfile",
            ]);
            assert.equal(remoteJenkins, "pipeline { /* UAT-HELM-app1 v2.4.0 */ }\n");

            const remoteTree = await git(repos.upstreamDir, ["ls-tree", "refs/heads/UAT-HELM-app1"]);
            assert.match(remoteTree, /^100755 blob [0-9a-f]+\tJenkinsfile$/m);

            const siblingFile = await git(repos.upstreamDir, [
                "show",
                "refs/heads/UAT-HELM-app1:helm/values.yaml",
            ]);
            assert.equal(siblingFile, "name: UAT-HELM-app1\n");

            const tagCollisionEnv = await git(repos.upstreamDir, [
                "show",
                "refs/heads/UAT-HELM-tag-collision:.env",
            ]);
            assert.equal(tagCollisionEnv, "BRANCH=UAT-HELM-tag-collision\n");

            const nestedEnv = await git(repos.upstreamDir, [
                "show",
                "refs/heads/UAT-HELM/nested-slash:.env",
            ]);
            assert.equal(nestedEnv, "BRANCH=UAT-HELM/nested-slash\n");

            const writtenReport = JSON.parse(await readFile(repos.reportPath, "utf8")) as Array<{
                branch: string;
                status: string;
            }>;
            assert.equal(writtenReport.length, 6);
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    it("supports paths containing spaces via NUL-delimited temp index updates", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await mkdir(join(workDir, "deploy config"), { recursive: true });
                await writeFile(
                    join(workDir, "deploy config", ".env"),
                    "BRANCH={{BRANCH}}\n",
                    "utf8",
                );
            },
            ["UAT-HELM-spaced"],
        );

        const ctx = createDefaultContext({
            repoDir: repos.mirrorDir,
            reportPath: repos.reportPath,
        });

        const finalCtx = await pipeline(
            isGitRepo,
            sync,
            getBranches,
            sanitize,
            filterBranches("^UAT-HELM.*"),
            validateFile(["deploy config/.env"]),
            processBranches,
        )(ctx);

        assert.equal(finalCtx.results[0]?.status, "updated");
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-spaced:deploy config/.env"]),
            "BRANCH=UAT-HELM-spaced\n",
        );
    });

    it("isolates a remote push rejection on one branch without stopping sibling branches", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
            },
            ["UAT-HELM-good-1", "UAT-HELM-protected", "UAT-HELM-good-2"],
        );

        // Install a real pre-receive hook on upstream that rejects UAT-HELM-protected only.
        const hookPath = join(repos.upstreamDir, "hooks", "pre-receive");
        await writeFile(
            hookPath,
            `#!/bin/sh
while read oldrev newrev refname; do
  if [ "$refname" = "refs/heads/UAT-HELM-protected" ]; then
    echo "protected branch cannot be updated" >&2
    exit 1
  fi
done
exit 0
`,
            "utf8",
        );
        await chmod(hookPath, 0o755);

        const protectedOldSha = (
            await git(repos.upstreamDir, ["rev-parse", "refs/heads/UAT-HELM-protected"])
        ).trim();

        const ctx = createDefaultContext({
            repoDir: repos.mirrorDir,
            reportPath: repos.reportPath,
            concurrency: 3,
            pushConcurrency: 2,
        });

        const finalCtx = await pipeline(
            isGitRepo,
            sync,
            getBranches,
            sanitize,
            filterBranches("^UAT-HELM.*"),
            validateFile([".env", "Jenkinsfile"]),
            processBranches,
            report,
        )(ctx);

        const byBranch = new Map(finalCtx.results.map((r) => [r.branch, r]));
        assert.equal(byBranch.get("UAT-HELM-good-1")?.status, "updated");
        assert.equal(byBranch.get("UAT-HELM-good-2")?.status, "updated");

        const protectedRes = byBranch.get("UAT-HELM-protected");
        assert.equal(protectedRes?.status, "failed");
        assert.equal(protectedRes?.oldSha, protectedOldSha);
        assert.equal(protectedRes?.newSha, null);
        assert.match(protectedRes?.error ?? "", /protected branch cannot be updated/);

        // Mirror local ref for failed branch must still point to oldSha (no stale advance).
        const mirrorProtectedSha = (
            await git(repos.mirrorDir, ["rev-parse", "refs/heads/UAT-HELM-protected"])
        ).trim();
        assert.equal(mirrorProtectedSha, protectedOldSha);

        // Good branches must have pushed to upstream despite the protected branch failing.
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-good-1:.env"]),
            "BRANCH=UAT-HELM-good-1\n",
        );
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-good-2:.env"]),
            "BRANCH=UAT-HELM-good-2\n",
        );

        const writtenReport = JSON.parse(await readFile(repos.reportPath, "utf8")) as Array<unknown>;
        assert.equal(writtenReport.length, 3);
    });

    it("isolates a render exception on one branch without stopping other branches", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
            },
            ["UAT-HELM-ok1", "UAT-HELM-boom", "UAT-HELM-ok2"],
        );

        const ctx = createDefaultContext({
            repoDir: repos.mirrorDir,
            reportPath: repos.reportPath,
            render: (_filePath, content, branch) => {
                if (branch === "UAT-HELM-boom") {
                    throw new Error("template syntax error");
                }
                return content.replaceAll("{{BRANCH}}", branch);
            },
        });

        const finalCtx = await pipeline(
            isGitRepo,
            sync,
            getBranches,
            sanitize,
            filterBranches("^UAT-HELM.*"),
            validateFile([".env", "Jenkinsfile"]),
            processBranches,
        )(ctx);

        const byBranch = new Map(finalCtx.results.map((r) => [r.branch, r]));
        assert.equal(byBranch.get("UAT-HELM-ok1")?.status, "updated");
        assert.equal(byBranch.get("UAT-HELM-ok2")?.status, "updated");
        assert.equal(byBranch.get("UAT-HELM-boom")?.status, "failed");
        assert.match(byBranch.get("UAT-HELM-boom")?.error ?? "", /template syntax error/);
        assert.ok(byBranch.get("UAT-HELM-boom")?.oldSha);

        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-ok1:.env"]),
            "BRANCH=UAT-HELM-ok1\n",
        );
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-ok2:.env"]),
            "BRANCH=UAT-HELM-ok2\n",
        );
    });

    it("keeps dryRun completely read-only on both mirror and upstream", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
            },
            ["UAT-HELM-dry"],
        );

        const beforeMirrorObjs = await git(repos.mirrorDir, ["rev-list", "--all", "--objects"]);
        const beforeUpstreamSha = (
            await git(repos.upstreamDir, ["rev-parse", "refs/heads/UAT-HELM-dry"])
        ).trim();

        const ctx = createDefaultContext({
            repoDir: repos.mirrorDir,
            reportPath: repos.reportPath,
            dryRun: true,
        });

        const finalCtx = await pipeline(
            isGitRepo,
            sync,
            getBranches,
            sanitize,
            filterBranches("^UAT-HELM.*"),
            validateFile([".env", "Jenkinsfile"]),
            processBranches,
        )(ctx);

        const afterMirrorObjs = await git(repos.mirrorDir, ["rev-list", "--all", "--objects"]);
        const afterUpstreamSha = (
            await git(repos.upstreamDir, ["rev-parse", "refs/heads/UAT-HELM-dry"])
        ).trim();

        assert.equal(afterMirrorObjs, beforeMirrorObjs);
        assert.equal(afterUpstreamSha, beforeUpstreamSha);
        assert.equal(finalCtx.results[0]?.status, "updated");
        assert.equal(finalCtx.results[0]?.newSha, null);
        assert.deepEqual(finalCtx.results[0]?.files, [".env"]);
    });

    it("isolates invalid/missing objects in createCatFileBatch without breaking sibling reads", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await writeFile(join(workDir, ".env"), "HELLO=world\n", "utf8");
            },
            ["UAT-HELM-cat"],
        );

        const validSha = (
            await git(repos.mirrorDir, ["rev-parse", "refs/heads/UAT-HELM-cat:.env"])
        ).trim();

        const catFile = createCatFileBatch(repos.mirrorDir);
        try {
            const [rMissing, rNewline, rValid1, rValid2] = await Promise.allSettled([
                catFile.readObject("0000000000000000000000000000000000000000"),
                catFile.readObject("bad\nsha"),
                catFile.readObject(validSha),
                catFile.readObject(validSha),
            ]);

            assert.equal(rMissing.status, "rejected");
            assert.equal(rNewline.status, "rejected");
            assert.equal(rValid1.status, "fulfilled");
            assert.equal(rValid2.status, "fulfilled");
            assert.equal(rValid1.value.toString("utf8"), "HELLO=world\n");
            assert.equal(rValid2.value.toString("utf8"), "HELLO=world\n");
        } finally {
            await catFile.close();
            // Calling close a second time must be idempotent.
            await catFile.close();
        }
    });

    it("rejects non-bare repos and nonexistent repo paths clearly", async () => {
        const repos = await createRealRepoPair(async () => {}, []);

        await assert.rejects(
            () => isGitRepo(createDefaultContext({ repoDir: repos.workDir })),
            /Expected bare git repository/,
        );

        await assert.rejects(
            () => isGitRepo(createDefaultContext({ repoDir: join(repos.root, "missing") })),
            /does not exist/,
        );
    });

    it("runs src/index.ts via node CLI with timestamped logs and exits 1 only after finishing sibling branches on partial failure", async () => {
        const repos = await createRealRepoPair(
            async (workDir) => {
                await writeFile(join(workDir, ".env"), "BRANCH={{BRANCH}}\n", "utf8");
                await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
            },
            ["UAT-HELM-cli-1", "UAT-HELM-cli-fail"],
        );

        const successRun = await runNodeCli(["src/index.ts"], {
            REPO_DIR: repos.mirrorDir,
            REPORT_PATH: repos.reportPath,
            IMAGE_TAG: "v9.9.9",
        });

        assert.equal(successRun.code, 0, successRun.stderr);
        assert.match(
            successRun.stdout,
            /^\[\d{4}-\d{2}-\d{2}T.*\] Branches in pipeline: 2/m,
        );
        assert.match(successRun.stdout, /Summary — updated: 2, unchanged: 0, invalid: 0, failed: 0/);
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-cli-1:.env"]),
            "BRANCH=UAT-HELM-cli-1\n",
        );

        // Pull updated commits into workDir, add a second template placeholder on both branches,
        // and block only UAT-HELM-cli-fail via pre-receive hook.
        await git(repos.workDir, ["fetch", "origin"]);
        for (const branch of ["UAT-HELM-cli-1", "UAT-HELM-cli-fail"]) {
            await git(repos.workDir, ["checkout", "-B", branch, `origin/${branch}`]);
            await writeFile(join(repos.workDir, ".env"), "TAG={{IMAGE_TAG}}\n", "utf8");
            await git(repos.workDir, ["commit", "-am", `re-template ${branch}`]);
            await git(repos.workDir, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
        }

        const hookPath = join(repos.upstreamDir, "hooks", "pre-receive");
        await writeFile(
            hookPath,
            `#!/bin/sh
while read oldrev newrev refname; do
  if [ "$refname" = "refs/heads/UAT-HELM-cli-fail" ]; then
    echo "blocked by hook" >&2
    exit 1
  fi
done
exit 0
`,
            "utf8",
        );
        await chmod(hookPath, 0o755);

        const partialFailRun = await runNodeCli(["src/index.ts"], {
            REPO_DIR: repos.mirrorDir,
            REPORT_PATH: repos.reportPath,
            IMAGE_TAG: "v10.0.0",
        });

        assert.equal(partialFailRun.code, 1);
        assert.match(
            partialFailRun.stdout,
            /Summary — updated: 1, unchanged: 0, invalid: 0, failed: 1/,
        );
        assert.match(partialFailRun.stderr, /UAT-HELM-cli-fail: .*blocked by hook/);
        assert.equal(
            await git(repos.upstreamDir, ["show", "refs/heads/UAT-HELM-cli-1:.env"]),
            "TAG=v10.0.0\n",
        );
    });
});
