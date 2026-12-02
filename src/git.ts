import { spawn } from "node:child_process";
import type { CatFileBatch, TreeEntry } from "./pipeline.ts";

interface ExecOptions {
    input?: string | Buffer;
    env?: NodeJS.ProcessEnv;
}

const SCRUBBED_GIT_ENV_KEYS = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_SUPER_PREFIX",
] as const;

export function redactUrlSecrets(value: string): string {
    return value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, "$1***@");
}

function buildCleanGitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of SCRUBBED_GIT_ENV_KEYS) {
        delete env[key];
    }
    if (env.GIT_TERMINAL_PROMPT === undefined) {
        env.GIT_TERMINAL_PROMPT = "0";
    }
    if (extraEnv) {
        Object.assign(env, extraEnv);
    }
    return env;
}

export function execGit(
    cwd: string,
    args: string[],
    options: ExecOptions = {},
): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn("git", args, {
            cwd,
            env: buildCleanGitEnv(options.env),
            stdio: ["pipe", "pipe", "pipe"],
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
        child.stdin.on("error", () => {
            // Ignore EPIPE when git exits before consuming all stdin; close handler reports the failure.
        });
        child.on("error", (err) => {
            reject(err);
        });

        child.on("close", (code, signal) => {
            const stdout = Buffer.concat(stdoutChunks).toString("utf8");
            if (code === 0) {
                resolve(stdout);
            } else {
                const stderr = redactUrlSecrets(Buffer.concat(stderrChunks).toString("utf8").trim());
                const status = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
                reject(new Error(`git ${args[0]} failed (${status}): ${stderr || "no stderr"}`));
            }
        });

        if (options.input !== undefined) {
            child.stdin.write(options.input);
        }
        child.stdin.end();
    });
}

export async function cloneBareRepo(
    parentDir: string,
    repoUrl: string,
    targetDir: string,
): Promise<void> {
    await execGit(parentDir, ["clone", "--bare", "--", repoUrl, targetDir]);
}

export async function isValidBareRepo(repoDir: string): Promise<boolean> {
    try {
        const out = await execGit(repoDir, ["rev-parse", "--is-bare-repository"]);
        return out.trim() === "true";
    } catch {
        return false;
    }
}

export async function getRemoteUrl(repoDir: string, remote: string): Promise<string | null> {
    try {
        const out = await execGit(repoDir, ["remote", "get-url", remote]);
        return out.trim() || null;
    } catch {
        return null;
    }
}

export async function setRemoteUrl(
    repoDir: string,
    remote: string,
    url: string,
): Promise<void> {
    await execGit(repoDir, ["remote", "set-url", remote, url]);
}

export async function ensureRemote(
    repoDir: string,
    remote: string,
    url: string,
): Promise<void> {
    const existing = await getRemoteUrl(repoDir, remote);
    if (existing === null) {
        await execGit(repoDir, ["remote", "add", remote, url]);
    } else if (existing !== url) {
        await setRemoteUrl(repoDir, remote, url);
    }
}

export async function ensureCommitIdentity(repoDir: string): Promise<void> {
    try {
        await execGit(repoDir, ["var", "GIT_AUTHOR_IDENT"]);
        await execGit(repoDir, ["var", "GIT_COMMITTER_IDENT"]);
    } catch {
        await execGit(repoDir, ["config", "user.name", "gitbatch"]);
        await execGit(repoDir, ["config", "user.email", "gitbatch@noreply.local"]);
    }
}

export async function revParse(repoDir: string, rev: string): Promise<string> {
    const out = await execGit(repoDir, ["rev-parse", "--verify", rev]);
    return out.trim();
}

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const PATHSPEC_FAST_PATH_LIMIT = 100;

// Uses literal pathspecs for small file sets and falls back to a full tree scan for huge target lists.
export async function lsTree(
    repoDir: string,
    treeSha: string,
    targetFiles: string[],
): Promise<Map<string, TreeEntry>> {
    const normalized = targetFiles
        .map((file) => file.replace(/^\.\//, ""))
        .filter((file) => file.length > 0);
    const wanted = new Set(normalized);
    const entries = new Map<string, TreeEntry>();
    if (wanted.size === 0) return entries;

    const args =
        wanted.size <= PATHSPEC_FAST_PATH_LIMIT
            ? ["--literal-pathspecs", "ls-tree", "-r", "-z", treeSha, "--", ...wanted]
            : ["ls-tree", "-r", "-z", treeSha];

    const out = await execGit(repoDir, args);
    for (const record of out.split("\0")) {
        if (!record) continue;
        const tabIdx = record.indexOf("\t");
        if (tabIdx === -1) continue;

        const filePath = record.slice(tabIdx + 1);
        if (!wanted.has(filePath)) continue;

        const [mode, type, sha] = record.slice(0, tabIdx).split(" ");
        if (type === "blob" && mode && REGULAR_FILE_MODES.has(mode) && sha) {
            entries.set(filePath, { mode, sha });
        }
    }

    return entries;
}

type PendingBatchItem = {
    sha: string;
    resolve: (data: Buffer) => void;
    reject: (err: Error) => void;
};

interface BatchWorker {
    readonly isDead: () => boolean;
    enqueue: (sha: string) => Promise<Buffer>;
    close: () => Promise<void>;
}

function spawnBatchWorker(repoDir: string): BatchWorker {
    const child = spawn("git", ["cat-file", "--batch"], {
        cwd: repoDir,
        env: buildCleanGitEnv(),
        stdio: ["pipe", "pipe", "pipe"],
    });

    const queue: PendingBatchItem[] = [];
    const stderrChunks: Buffer[] = [];
    let buffer: Buffer = Buffer.alloc(0);
    let closed = false;
    let fatalError: Error | null = null;

    const failAll = (err: Error) => {
        if (!fatalError) {
            fatalError = err;
        }
        while (queue.length > 0) {
            queue.shift()!.reject(fatalError);
        }
        if (!closed && child.exitCode === null && child.signalCode === null) {
            child.kill();
        }
    };

    child.stdin.on("error", (err) => {
        failAll(new Error(`git cat-file --batch stdin error: ${err.message}`));
    });

    child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
        closed = true;
        failAll(err);
    });

    child.on("close", (code, signal) => {
        closed = true;
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (queue.length > 0 || (code !== null && code !== 0) || signal !== null) {
            const detail = stderr || (code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`);
            failAll(new Error(`git cat-file --batch exited unexpectedly (${detail})`));
        }
    });

    child.stdout.on("data", (chunk: Buffer) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

        while (queue.length > 0) {
            const newlineIdx = buffer.indexOf(0x0a);
            if (newlineIdx === -1) break;

            const header = buffer.subarray(0, newlineIdx).toString("utf8");
            if (
                header.endsWith(" missing") ||
                header.endsWith(" ambiguous") ||
                header.endsWith(" excluded")
            ) {
                buffer =
                    newlineIdx + 1 >= buffer.length
                        ? Buffer.alloc(0)
                        : buffer.subarray(newlineIdx + 1);
                const item = queue.shift()!;
                item.reject(new Error(`Git object unavailable (${header}): ${item.sha}`));
                continue;
            }

            const match = /^([0-9a-f]+) (\S+) (\d+)$/.exec(header);
            if (!match) {
                failAll(new Error(`Unexpected git cat-file --batch header: ${header}`));
                return;
            }

            const size = Number(match[3]);
            if (!Number.isSafeInteger(size) || size < 0) {
                failAll(new Error(`Invalid git object size in header: ${header}`));
                return;
            }

            const bodyStart = newlineIdx + 1;
            const frameEnd = bodyStart + size + 1; // header + \n + payload + trailing \n
            if (buffer.length < frameEnd) break;

            const body = Buffer.from(buffer.subarray(bodyStart, bodyStart + size));
            buffer = frameEnd >= buffer.length ? Buffer.alloc(0) : buffer.subarray(frameEnd);
            queue.shift()!.resolve(body);
        }
    });

    return {
        isDead: () => closed || fatalError !== null,
        enqueue(sha: string): Promise<Buffer> {
            if (fatalError) return Promise.reject(fatalError);
            if (closed) return Promise.reject(new Error("git cat-file --batch worker is closed"));
            return new Promise((resolve, reject) => {
                queue.push({ sha, resolve, reject });
                child.stdin.write(`${sha}\n`);
            });
        },
        close(): Promise<void> {
            return new Promise((resolve) => {
                if (closed) {
                    resolve();
                    return;
                }
                child.once("close", () => resolve());
                child.stdin.end();
            });
        },
    };
}

// Self-healing long-lived batch reader: isolates per-object errors and respawns on worker crash.
export function createCatFileBatch(repoDir: string): CatFileBatch {
    let worker: BatchWorker | null = null;
    let explicitlyClosed = false;

    return {
        readObject(sha: string): Promise<Buffer> {
            if (explicitlyClosed) {
                return Promise.reject(new Error("CatFileBatch has already been closed"));
            }
            if (!sha || /[\r\n\0]/.test(sha)) {
                return Promise.reject(new Error(`Invalid git object specifier: ${JSON.stringify(sha)}`));
            }
            if (!worker || worker.isDead()) {
                worker = spawnBatchWorker(repoDir);
            }
            return worker.enqueue(sha);
        },
        async close(): Promise<void> {
            explicitlyClosed = true;
            if (worker) {
                await worker.close();
            }
        },
    };
}

export async function hashObject(
    repoDir: string,
    content: string | Buffer,
): Promise<string> {
    const out = await execGit(repoDir, ["hash-object", "-w", "--stdin"], {
        input: content,
    });
    return out.trim();
}

export async function buildTreeWithTempIndex(
    repoDir: string,
    indexPath: string,
    oldTreeSha: string,
    updates: Array<{ path: string; mode: string; sha: string }>,
): Promise<string> {
    const env = { GIT_INDEX_FILE: indexPath };

    await execGit(repoDir, ["read-tree", oldTreeSha], { env });

    if (updates.length > 0) {
        const indexRecords = updates
            .map((u) => `${u.mode} ${u.sha}\t${u.path}\0`)
            .join("");

        await execGit(repoDir, ["update-index", "-z", "--index-info"], {
            env,
            input: indexRecords,
        });
    }

    const newTreeSha = await execGit(repoDir, ["write-tree"], { env });
    return newTreeSha.trim();
}

export async function commitTree(
    repoDir: string,
    treeSha: string,
    parentSha: string,
    message: string,
): Promise<string> {
    const out = await execGit(repoDir, [
        "commit-tree",
        treeSha,
        "-p",
        parentSha,
        "-m",
        message,
    ]);
    return out.trim();
}

export async function updateRef(
    repoDir: string,
    branch: string,
    newSha: string,
    oldSha: string,
): Promise<void> {
    await execGit(repoDir, ["update-ref", `refs/heads/${branch}`, newSha, oldSha]);
}

export async function pushBranch(
    repoDir: string,
    remote: string,
    branch: string,
    newSha: string,
): Promise<void> {
    await execGit(repoDir, ["push", remote, `${newSha}:refs/heads/${branch}`]);
}

export async function pushBranches(
    repoDir: string,
    remote: string,
    branches: string[],
): Promise<void> {
    if (branches.length === 0) return;
    const refspecs = branches.map((b) => `refs/heads/${b}:refs/heads/${b}`);
    await execGit(repoDir, ["push", remote, ...refspecs]);
}
