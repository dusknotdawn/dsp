import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    cpSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openReport, reportPush, sindriResultsPush } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schema } from "effect";

import { submitMimirRun } from "./ci-mimir.mjs";

const ciScript = new URL("ci.mjs", import.meta.url);
const passingResult = {
    checks: ["typecheck"],
    checkRuns: [{ checkKey: "command:0", name: "typecheck" }],
    diagnostics: [],
    commandViolations: [],
    toolFailures: [],
    exceptionCount: 0,
};

async function runGate(
    qualityExit,
    { missingArchive = false, replay = false } = {},
) {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-test-"));
    const cwd = workspace.path;
    const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    git(
        "-c",
        "user.name=DSP",
        "-c",
        "user.email=dsp@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture",
    );
    cpSync(new URL("../mimir.json", import.meta.url), join(cwd, "mimir.json"));

    const reportId = await Effect.runPromise(
        Effect.gen(function* () {
            const writer = yield* openReport({
                root: cwd,
                project: "dusk-shared-packages",
                projectName: "Dusk shared packages",
                kind: "unit",
                groups: ["test-effect-unit"],
                modules: [],
                files: [],
                command: "pnpm test:unit",
            });
            yield* writer.append({
                key: "determinism",
                title: ["uses a deterministic clock"],
                file: "packages/test-effect/determinism.test.ts",
                module: "test-effect",
                attempt: 1,
                outcome: "passed",
                durationMs: 1,
                attachments: [],
            });
            yield* writer.close();
            return writer.id;
        }).pipe(Effect.provide(NodeServices.layer)),
    );
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    const pnpm = join(bin, "pnpm");
    const result = qualityExit
        ? { error: { code: "EXECUTION_ERROR", message: "tool could not start" } }
        : passingResult;
    writeFileSync(
        pnpm,
        `#!/bin/sh
[ -z "$MIMIR_API_KEY" ] || exit 99
case "$1" in
    install) exit 0 ;;
    quality)
        [ "$2" = "--json-file" ] || exit 98
        printf '%s' '${JSON.stringify(result)}' > "$3"
        exit ${qualityExit} ;;
    test:unit)
        mv "staged-report" ".reports/${reportId}"
        ;;
    *) exit 97 ;;
esac
`,
    );
    renameSync(join(cwd, ".reports", reportId), join(cwd, "staged-report"));
    chmodSync(pnpm, 0o755);

    const gate = spawnSync(process.execPath, [ciScript.pathname, "gate"], {
        cwd,
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_ACTIONS: "false",
            GITHUB_EVENT_PATH: "",
            CI_UNIT_SHARDED: "",
            MIMIR_API_KEY: "",
        },
        encoding: "utf8",
    });
    assert.equal(gate.status, qualityExit, gate.stderr);

    const archive = join(cwd, "results.zip");
    writeFileSync(
        join(cwd, "ci.json"),
        '{"repository":"other/repository","jobId":999}',
    );
    execFileSync(
        "python3",
        [
            "-I",
            "-m",
            "zipfile",
            "-c",
            archive,
            "mimir.json",
            "ci.json",
            "ci-reports",
            ".reports",
        ],
        { cwd },
    );

    const pushes = [];
    const key = "test-key-not-for-logs";
    const receiver = createServer((request, response) => {
        if (request.method === "GET") {
            if (
                request.url.startsWith(
                    "/repos/DuskNotDawn/DSP/actions/runs/123/jobs?",
                )
            ) {
                response.end(
                    JSON.stringify({
                        jobs: [
                            {
                                id: 456,
                                name: "ci / gate",
                                run_id: 123,
                                run_attempt: 1,
                                runner_name: "producer-runner",
                                head_sha: "b".repeat(40),
                                steps: [
                                    {
                                        name: "Expect Mimir results artifact",
                                        conclusion: "success",
                                    },
                                ],
                            },
                            {
                                id: 457,
                                name: "ci / db",
                                run_id: 123,
                                run_attempt: 1,
                                steps: [
                                    {
                                        name: "Upload Mimir results",
                                        conclusion: "success",
                                    },
                                    {
                                        name: "Expect Mimir results artifact",
                                        conclusion: missingArchive
                                            ? "success"
                                            : "skipped",
                                    },
                                ],
                            },
                            { id: 789, name: "ci / submit Mimir results" },
                        ],
                    }),
                );
            } else if (
                request.url.startsWith(
                    "/repos/DuskNotDawn/DSP/actions/runs/123/artifacts?",
                )
            ) {
                response.end(
                    JSON.stringify({
                        artifacts: [
                            { id: 10, name: "dsp-mimir-1-456", expired: false },
                            { id: 11, name: "dsp-mimir-2-999", expired: false },
                        ],
                    }),
                );
            } else if (
                request.url === "/repos/DuskNotDawn/DSP/actions/artifacts/10/zip"
            ) {
                response.end(readFileSync(archive));
            } else {
                assert.fail(`Unexpected GitHub request: ${request.url}`);
            }
            return;
        }
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            pushes.push({
                path: request.url,
                key: request.headers["x-api-key"],
                data: JSON.parse(body),
            });
            if (request.url === "/api/reports") {
                response.writeHead(200).end('{"attachments":[]}');
            } else if (qualityExit && pushes.length === 1) {
                response.writeHead(503).end();
            } else if (qualityExit) {
                response.writeHead(204).end();
            } else {
                response
                    .writeHead(409)
                    .end(JSON.stringify({ error: "Update the DSP pin" }));
            }
        });
    });
    try {
        await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${receiver.address().port}`;
        const options = {
            github: {
                api: url,
                token: "fake-github-token",
                repository: "DuskNotDawn/DSP",
                runId: 123,
                attempt: 2,
                submissionJobId: 789,
                branch: "trusted-branch",
            },
            destination: { apiKey: key, url },
            dspPin: "a".repeat(40),
        };
        const submissionSucceeded = await submitMimirRun(options);
        if (replay) {
            assert.equal(await submitMimirRun(options), true);
        }
        assert.deepEqual(
            pushes.map(({ path }) => path),
            [
                "/api/sindri-results",
                ...(qualityExit ? ["/api/sindri-results"] : []),
                "/api/reports",
                ...(replay ? ["/api/sindri-results", "/api/reports"] : []),
            ],
        );
        for (const push of pushes) {
            assert.equal(push.key, key);
            assert.ok(
                Schema.is(
                    push.path === "/api/reports" ? reportPush : sindriResultsPush,
                )(push.data),
            );
            assert.deepEqual(push.data.ci, {
                repository: "DuskNotDawn/DSP",
                runId: 123,
                attempt: 1,
                jobId: 456,
                runnerName: "producer-runner",
                dspPin: "a".repeat(40),
            });
        }
        assert.deepEqual(pushes[0].data.results, result);
        assert.equal(pushes.at(-1).data.report.id, reportId);
        assert.equal(pushes.at(-1).data.cases[0].key, "determinism");
        assert.equal(pushes[0].data.branch, "trusted-branch");
        assert.equal(pushes[0].data.sha, "b".repeat(40));
        return { submissionSucceeded, pushes };
    } finally {
        receiver.close();
    }
}

await test("failed quality leaves its result and unit reports for retries and archive replays", async () => {
    const { submissionSucceeded, pushes } = await runGate(2, { replay: true });
    assert.equal(submissionSucceeded, true);
    assert.equal(pushes[0].data.submissionId, pushes[1].data.submissionId);
    assert.equal(pushes[0].data.submissionId, pushes[3].data.submissionId);
});

await test("Mimir rejection fails submission while the gate stays green and reports still arrive", async () => {
    const { submissionSucceeded } = await runGate(0);
    assert.equal(submissionSucceeded, false);
});

await test("a missing producer artifact fails submission after delivering a healthy archive", async () => {
    const { submissionSucceeded, pushes } = await runGate(2, {
        missingArchive: true,
    });
    assert.equal(submissionSucceeded, false);
    assert.equal(pushes.at(-1).data.ci.jobId, 456);
});
