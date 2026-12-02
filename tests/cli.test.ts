import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { execGit } from "../src/git.ts";
import { runCli } from "../src/runner.ts";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "gitbatch-cli-test-"));
    tempDirs.push(dir);
    return dir;
}

function execCommand(
    cmd: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(cmd, args, {
            cwd: options.cwd ?? PROJECT_ROOT,
            env: options.env ? { ...process.env, ...options.env } : process.env,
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

async function createUpstreamRepo(
    branches: string[],
    seedFile?: (workDir: string, branch: string) => Promise<void>,
): Promise<{ root: string; upstreamDir: string }> {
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
    await execGit(workDir, ["commit", "-m", "init"]);
    await execGit(workDir, ["remote", "add", "origin", upstreamDir]);
    await execGit(workDir, ["push", "-u", "origin", "refs/heads/main:refs/heads/main"]);

    for (const branch of branches) {
        await execGit(workDir, ["checkout", "-B", branch, "main"]);
        if (seedFile) {
            await seedFile(workDir, branch);
        } else {
            await writeFile(
                join(workDir, ".env"),
                "BRANCH={{BRANCH}}\nENV={{ENV}}\nTAG={{IMAGE_TAG}}\n",
                "utf8",
            );
            await writeFile(join(workDir, "Jenkinsfile"), "pipeline {}\n", "utf8");
        }
        await execGit(workDir, ["add", "-A"]);
        await execGit(workDir, ["commit", "-m", `seed ${branch}`]);
        await execGit(workDir, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    }

    return { root, upstreamDir };
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await rm(dir, { recursive: true, force: true });
    }
});

describe("gitbatch npm CLI wrapper", () => {
    it("supports --help, help, cache --help, --version, and rejects unknown options with exit code 2", async () => {
        const helpRun = await execCommand(process.execPath, ["src/cli.ts", "--help"]);
        assert.equal(helpRun.code, 0, helpRun.stderr);
        assert.match(helpRun.stdout, /Usage:\s+gitbatch \[options\]/);
        assert.match(helpRun.stdout, /--repo <url>/);
        assert.match(helpRun.stdout, /Template Rendering:/);
        assert.match(helpRun.stdout, /Report & Branch Statuses:/);
        assert.match(helpRun.stdout, /Exit Codes:/);
        assert.match(helpRun.stdout, /gitbatch cache <list\|remove\|prune\|clear>/);

        const helpCmd = await execCommand(process.execPath, ["src/cli.ts", "help"]);
        assert.equal(helpCmd.code, 0, helpCmd.stderr);
        assert.equal(helpCmd.stdout, helpRun.stdout);

        const cacheHelp = await execCommand(process.execPath, ["src/cli.ts", "cache", "--help"]);
        assert.equal(cacheHelp.code, 0, cacheHelp.stderr);
        assert.match(cacheHelp.stdout, /gitbatch cache — Manage cached bare Git repositories/);
        assert.match(cacheHelp.stdout, /remove, rm/);

        const helpCacheCmd = await execCommand(process.execPath, ["src/cli.ts", "help", "cache"]);
        assert.equal(helpCacheCmd.code, 0, helpCacheCmd.stderr);
        assert.equal(helpCacheCmd.stdout, cacheHelp.stdout);

        const verRun = await execCommand(process.execPath, ["src/cli.ts", "--version"]);
        assert.equal(verRun.code, 0, verRun.stderr);
        assert.match(verRun.stdout, /^gitbatch v\d+\.\d+\.\d+/);

        const badFlag = await execCommand(process.execPath, ["src/cli.ts", "--unknown-flag"]);
        assert.equal(badFlag.code, 2);
        assert.match(badFlag.stderr, /Unknown option: --unknown-flag/);

        const code = await runCli(["unexpected-arg"]);
        assert.equal(code, 2);
    });

    it("supports --branch, --files, --var, --tag, --render, --no-report, and cache subcommands", async () => {
        const { root, upstreamDir } = await createUpstreamRepo(
            ["release-1", "UAT-HELM-ignore"],
            async (workDir) => {
                await writeFile(
                    join(workDir, "deploy.env"),
                    "BRANCH={{BRANCH}}\nENV={{ENV}}\nTAG={{IMAGE_TAG}}\n",
                    "utf8",
                );
            },
        );
        const cacheDir = join(root, "cache");
        const reportPath = join(root, "should-not-exist.json");

        // Run with --branch, --files, --var, --tag, --no-report.
        const run1 = await execCommand(process.execPath, [
            "src/cli.ts",
            `--repo=${upstreamDir}`,
            `--cache-dir=${cacheDir}`,
            "--branch=^release-.*",
            "--files=deploy.env",
            "--var=ENV=production",
            "--tag=v5.1.0",
            "--no-report",
            `--report=${reportPath}`,
        ]);

        assert.equal(run1.code, 0, run1.stderr);
        assert.match(run1.stdout, /Summary — updated: 1, unchanged: 0, invalid: 0, failed: 0/);
        assert.equal(
            await execGit(upstreamDir, ["show", "refs/heads/release-1:deploy.env"]),
            "BRANCH=release-1\nENV=production\nTAG=v5.1.0\n",
        );
        // --no-report must skip writing the report file.
        await assert.rejects(() => stat(reportPath));

        // Test cache list / remove / clear subcommands via CLI.
        const cacheList = await execCommand(process.execPath, [
            "src/cli.ts",
            "cache",
            "list",
            `--cache-dir=${cacheDir}`,
        ]);
        assert.equal(cacheList.code, 0, cacheList.stderr);
        assert.match(cacheList.stdout, /upstream\.git/);

        // Test custom --render module.
        const renderMod = join(root, "custom-render.mjs");
        await writeFile(
            renderMod,
            `export default function render(filePath, content, branch) {
  return content + "RENDERED_BY=" + branch + ":" + filePath + "\\n";
}\n`,
            "utf8",
        );
        const run2 = await execCommand(process.execPath, [
            "src/cli.ts",
            `--repo=${upstreamDir}`,
            `--cache-dir=${cacheDir}`,
            "--branch=^release-.*",
            "--file=deploy.env",
            `--render=${renderMod}`,
            "--no-report",
        ]);
        assert.equal(run2.code, 0, run2.stderr);
        assert.match(
            await execGit(upstreamDir, ["show", "refs/heads/release-1:deploy.env"]),
            /RENDERED_BY=release-1:deploy\.env/,
        );

        const cacheRemove = await execCommand(process.execPath, [
            "src/cli.ts",
            "cache",
            "remove",
            `--repo=${upstreamDir}`,
            `--cache-dir=${cacheDir}`,
        ]);
        assert.equal(cacheRemove.code, 0, cacheRemove.stderr);
        assert.match(cacheRemove.stdout, /Removed cached repository/);

        const cacheClear = await execCommand(process.execPath, [
            "src/cli.ts",
            "cache",
            "clear",
            `--cache-dir=${cacheDir}`,
        ]);
        assert.equal(cacheClear.code, 0, cacheClear.stderr);
    });

    it("works as a built & packed npm tarball inside node_modules/.bin and ESM import", async () => {
        const build = await execCommand("npm", ["run", "build"]);
        assert.equal(build.code, 0, build.stderr);

        const packDir = await makeTempDir();
        const pack = await execCommand("npm", ["pack", "--pack-destination", packDir]);
        assert.equal(pack.code, 0, pack.stderr);

        const tarballName = pack.stdout.trim().split("\n").pop()!;
        const tarballPath = join(packDir, tarballName);

        const consumerDir = join(packDir, "consumer");
        const nmDir = join(consumerDir, "node_modules");
        const pkgDir = join(nmDir, "gitbatch");
        const binDir = join(nmDir, ".bin");

        await mkdir(pkgDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await writeFile(
            join(consumerDir, "package.json"),
            JSON.stringify({ name: "consumer", type: "module" }),
            "utf8",
        );

        const untar = await execCommand("tar", ["-xzf", tarballPath, "-C", pkgDir, "--strip-components=1"]);
        assert.equal(untar.code, 0, untar.stderr);

        await symlink(join(PROJECT_ROOT, "node_modules", "p-limit"), join(nmDir, "p-limit"));
        await symlink("../gitbatch/dist/cli.js", join(binDir, "gitbatch"));

        const binPath = join(binDir, "gitbatch");

        // Verify installed bin symlink runs --help and --version inside node_modules.
        const binHelp = await execCommand(binPath, ["--help"], { cwd: consumerDir });
        assert.equal(binHelp.code, 0, binHelp.stderr);
        assert.match(binHelp.stdout, /gitbatch — Concurrent branch batch-processing/);

        // Verify installed bin processes a real bare repo end-to-end.
        const { upstreamDir } = await createUpstreamRepo(["UAT-HELM-npm-pkg"]);
        const binRun = await execCommand(
            binPath,
            [`--repo=${upstreamDir}`, "--no-cache", "--var=ENV=staging", "--tag=v7.0.0", "--no-report"],
            { cwd: consumerDir },
        );
        assert.equal(binRun.code, 0, binRun.stderr);
        assert.equal(
            await execGit(upstreamDir, ["show", "refs/heads/UAT-HELM-npm-pkg:.env"]),
            "BRANCH=UAT-HELM-npm-pkg\nENV=staging\nTAG=v7.0.0\n",
        );

        // Verify ESM programmatic import of "gitbatch" resolves ./dist/mod.js cleanly.
        const esmImport = await execCommand(
            process.execPath,
            [
                "-e",
                "import('gitbatch').then(m => { if (typeof m.pipeline !== 'function' || typeof m.processBranches !== 'function') process.exit(1); console.log('IMPORT_OK'); })",
            ],
            { cwd: consumerDir },
        );
        assert.equal(esmImport.code, 0, esmImport.stderr);
        assert.match(esmImport.stdout, /IMPORT_OK/);
    });
});
