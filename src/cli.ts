#!/usr/bin/env node
import { runCli } from "./runner.ts";

const exitCode = await runCli(process.argv.slice(2));
if (exitCode !== 0) {
    process.exitCode = exitCode;
}
