import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { BranchStatus, PipelineContext, Step } from "./pipeline.ts";

export const report: Step<PipelineContext> = async (ctx) => {
    const counts: Record<BranchStatus, number> = {
        updated: 0,
        unchanged: 0,
        invalid: 0,
        failed: 0,
    };

    for (const item of ctx.results) {
        counts[item.status] += 1;
    }

    console.log(
        `Summary — updated: ${counts.updated}, unchanged: ${counts.unchanged}, invalid: ${counts.invalid}, failed: ${counts.failed}`,
    );

    const failures = ctx.results.filter((r) => r.status === "failed");
    if (failures.length > 0) {
        console.error("Failures:");
        for (const f of failures) {
            console.error(`  - ${f.branch}: ${f.error ?? "Unknown error"}`);
        }
    }

    if (!ctx.skipReport) {
        await mkdir(dirname(ctx.reportPath), { recursive: true });
        await writeFile(ctx.reportPath, `${JSON.stringify(ctx.results, null, 2)}\n`, "utf8");
    }

    return { ...ctx };
};
