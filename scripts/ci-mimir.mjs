import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import { mimirConfig, pushReport, pushSindriResults } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schema } from "effect";

const decodeConfig = Schema.decodeUnknownSync(
    Schema.fromJsonString(mimirConfig),
    { onExcessProperty: "error" },
);

function warnMimir(message) {
    console.warn(`Mimir warning: ${message}`);
}

function reportFolders() {
    try {
        return readdirSync(".reports", { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
}

function checkout(...args) {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
}

async function submit(label, effect) {
    try {
        const result = await Effect.runPromise(
            effect.pipe(
                Effect.provide(NodeServices.layer),
                Effect.timeout("15 seconds"),
                Effect.retry({
                    times: 1,
                    while: (error) =>
                        error._tag === "TimeoutError" ||
                        error.message.startsWith("Cannot reach Mimir") ||
                        error.status === 429 ||
                        error.status >= 500,
                }),
            ),
        );
        console.log(`Mimir ${label} submission accepted`);
        return result;
    } catch (error) {
        // A server error body can contain secrets. Log only known messages and status.
        const reason =
            error.message === "Update the DSP pin"
                ? "Update the DSP pin"
                : error.status
                  ? `HTTP ${error.status}`
                  : "could not submit results";
        warnMimir(`${label}: ${reason}`);
    }
}

export function startMimirPush(apiKey) {
    const destination = {
        apiKey,
        url: process.env.MIMIR_URL || "https://mimir.emetaline.com",
    };
    const ci = {
        repository: process.env.GITHUB_REPOSITORY,
        runId: Number(process.env.GITHUB_RUN_ID),
        attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        ...(process.env.DSP_CI_JOB_ID
            ? { jobId: Number(process.env.DSP_CI_JOB_ID) }
            : { runnerName: process.env.RUNNER_NAME }),
        ...(process.env.DSP_PIN ? { dspPin: process.env.DSP_PIN } : {}),
    };
    const existing = new Set(reportFolders());

    return async (sindriFile) => {
        if (sindriFile) {
            try {
                const { project, name, modules } = decodeConfig(
                    readFileSync("mimir.json", "utf8"),
                );
                // Both HTTP attempts reuse this invocation's submission ID.
                await submit(
                    "Sindri",
                    pushSindriResults(destination, {
                        submissionId: randomUUID(),
                        project,
                        name,
                        modules,
                        sha: checkout("rev-parse", "HEAD"),
                        branch: checkout("rev-parse", "--abbrev-ref", "HEAD"),
                        results: JSON.parse(readFileSync(sindriFile, "utf8")),
                        ci,
                    }),
                );
            } catch {
                warnMimir("could not read Sindri results");
            }
        }
        try {
            for (const name of reportFolders()) {
                if (existing.has(name)) continue;
                existing.add(name);
                const snapshot = await submit(
                    "Report",
                    pushReport(destination, {
                        directory: `.reports/${name}`,
                        ci,
                    }),
                );
                if (snapshot?.pendingAttachments.length) {
                    warnMimir(
                        `report has ${snapshot.pendingAttachments.length} pending attachments`,
                    );
                }
            }
        } catch {
            warnMimir("could not list report folders");
        }
    };
}
