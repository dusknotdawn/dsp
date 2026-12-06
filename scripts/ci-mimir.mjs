import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    createWriteStream,
    existsSync,
    mkdtempDisposableSync,
    readdirSync,
    readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { mimirConfig, pushReport, pushSindriResults } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schedule, Schema } from "effect";

const decodeConfig = Schema.decodeUnknownSync(
    Schema.fromJsonString(mimirConfig),
    { onExcessProperty: "error" },
);

async function submit(label, jobId, effect) {
    try {
        const result = await Effect.runPromise(
            effect.pipe(
                Effect.provide(NodeServices.layer),
                Effect.timeout("15 seconds"),
                Effect.retry({
                    times: 2,
                    schedule: Schedule.spaced("2 seconds"),
                    while: (error) =>
                        error._tag === "TimeoutError" ||
                        error.message.startsWith("Cannot reach Mimir") ||
                        error.status === 429 ||
                        error.status >= 500,
                }),
            ),
        );
        console.log(`Mimir ${label} submission accepted (GitHub job ${jobId})`);
        return { result };
    } catch (error) {
        // A server error body can contain secrets. Log only known messages and status.
        const reason =
            error.message === "Update the DSP pin"
                ? "Update the DSP pin"
                : error.status
                  ? `HTTP ${error.status}`
                  : "could not submit results";
        console.warn(
            `Mimir warning: ${label} for GitHub job ${jobId}: ${reason}`,
        );
    }
}

function sindriSubmissionId({ repository, runId, attempt, jobId }) {
    const input = JSON.stringify([
        repository.toLowerCase(),
        runId,
        attempt,
        jobId,
    ]);
    const bytes = createHash("sha256").update(input).digest().subarray(0, 16);
    // Mark the hash-derived ID as an RFC 9562 version 8 UUID.
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20),
    ].join("-");
}

async function submitArchive(destination, directory, ci, sha, branch) {
    let success = true;
    const sindriFile = join(directory, "ci-reports", "sindri.json");
    if (existsSync(sindriFile)) {
        try {
            const { project, name, modules } = decodeConfig(
                readFileSync(join(directory, "mimir.json"), "utf8"),
            );
            const result = await submit(
                "Sindri",
                ci.jobId,
                pushSindriResults(destination, {
                    submissionId: sindriSubmissionId(ci),
                    project,
                    name,
                    modules,
                    sha,
                    branch,
                    results: JSON.parse(readFileSync(sindriFile, "utf8")),
                    ci,
                }),
            );
            success = result !== undefined;
        } catch {
            console.warn(
                `Mimir warning: could not read Sindri results for GitHub job ${ci.jobId}`,
            );
            success = false;
        }
    }

    const reports = join(directory, ".reports");
    if (existsSync(reports)) {
        for (const entry of readdirSync(reports, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const submission = await submit(
                "Report",
                ci.jobId,
                pushReport(destination, {
                    directory: join(reports, entry.name),
                    ci,
                }),
            );
            if (!submission) success = false;
            const snapshot = submission?.result;
            if (snapshot?.pendingAttachments.length) {
                console.warn(
                    `Mimir warning: GitHub job ${ci.jobId} has ${snapshot.pendingAttachments.length} pending attachments`,
                );
                success = false;
            }
        }
    }
    return success;
}

async function githubGet(github, path) {
    const response = await fetch(github.api + path, {
        headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${github.token}`,
        },
        signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok)
        throw new Error(`GitHub API returned HTTP ${response.status}`);
    return response;
}

async function listRunItems(github, path, key) {
    const items = [];
    for (let page = 1; ; page++) {
        const response = await githubGet(
            github,
            `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
        );
        const batch = (await response.json())[key];
        items.push(...batch);
        if (batch.length < 100) return items;
    }
}

export async function submitMimirRun({ github, destination, dspPin }) {
    const run = `/repos/${github.repository}/actions/runs/${github.runId}`;
    const [jobs, artifacts] = await Promise.all([
        listRunItems(github, `${run}/jobs?filter=all`, "jobs"),
        listRunItems(github, `${run}/artifacts`, "artifacts"),
    ]);

    const submitJob = jobs.find((job) => job.id === github.submissionJobId);
    const submitName = "submit Mimir results";
    if (!submitJob?.name.endsWith(` / ${submitName}`)) {
        throw new Error("Missing GitHub submission job");
    }
    const jobPrefix = submitJob.name.slice(0, -submitName.length);
    const producerName = /^(gate|db|(browser|db|unit)-shard \([1-9]\d*\))$/u;

    // Query earlier attempts too. Rerunning just this job reuses the producers'
    // archives and attributes each result to the attempt that actually ran it.
    const producers = new Map(
        jobs
            .filter(
                (job) =>
                    job.name.startsWith(jobPrefix) &&
                    producerName.test(job.name.slice(jobPrefix.length)) &&
                    job.run_id === github.runId &&
                    job.run_attempt <= github.attempt &&
                    job.steps?.some(
                        (step) =>
                            step.name === "Expect Mimir results artifact" &&
                            step.conclusion === "success",
                    ),
            )
            .map((job) => [`dsp-mimir-${job.run_attempt}-${job.id}`, job]),
    );

    const archives = new Map(
        artifacts
            .filter(
                (artifact) =>
                    !artifact.expired && Number.isSafeInteger(artifact.id),
            )
            .map((artifact) => [artifact.name, artifact]),
    );
    let success = true;
    let count = 0;
    for (const [name, job] of producers) {
        const artifact = archives.get(name);
        if (!artifact) {
            console.warn(`Mimir warning: missing expected artifact ${name}`);
            success = false;
            continue;
        }
        count++;

        const ci = {
            repository: github.repository,
            runId: github.runId,
            attempt: job.run_attempt,
            jobId: job.id,
            runnerName: job.runner_name,
            dspPin,
        };
        try {
            using temp = mkdtempDisposableSync(join(tmpdir(), "dsp-mimir-"));
            const archive = join(temp.path, "results.zip");
            const response = await githubGet(
                github,
                `/repos/${github.repository}/actions/artifacts/${artifact.id}/zip`,
            );
            await pipeline(
                Readable.fromWeb(response.body),
                createWriteStream(archive),
            );
            const directory = join(temp.path, "data");
            // Python's ZIP extractor writes ordinary files, including entries
            // marked as symlinks. Artifact paths stay under this temp directory.
            execFileSync(
                "python3",
                ["-I", "-m", "zipfile", "-e", archive, directory],
                {
                    env: {},
                    stdio: "ignore",
                },
            );
            if (
                !(await submitArchive(
                    destination,
                    directory,
                    ci,
                    job.head_sha,
                    github.branch,
                ))
            ) {
                success = false;
            }
        } catch {
            console.warn(
                `Mimir warning: could not process archive for GitHub job ${job.id}`,
            );
            success = false;
        }
    }
    console.log(`Mimir processed ${count} job artifact(s)`);
    return success;
}

if (import.meta.main) {
    try {
        const success = await submitMimirRun({
            github: {
                api: process.env.GITHUB_API_URL,
                token: process.env.GH_TOKEN,
                repository: process.env.GITHUB_REPOSITORY,
                runId: Number(process.env.GITHUB_RUN_ID),
                attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
                submissionJobId: Number(process.env.DSP_SUBMISSION_JOB_ID),
                branch:
                    process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME,
            },
            destination: {
                apiKey: process.env.MIMIR_API_KEY,
                url: "https://mimir.emetaline.com",
            },
            dspPin: process.env.DSP_PIN,
        });
        if (!success) process.exitCode = 1;
    } catch {
        console.error(
            "Mimir submission could not read the GitHub run or its artifacts",
        );
        process.exitCode = 1;
    }
}
