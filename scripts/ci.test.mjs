import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
    chmodSync,
    cpSync,
    mkdirSync,
    mkdtempDisposableSync,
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

const ciScript = new URL("ci.mjs", import.meta.url);
const passingResult = {
    checks: ["typecheck"],
    checkRuns: [{ checkKey: "command:0", name: "typecheck" }],
    diagnostics: [],
    commandViolations: [],
    toolFailures: [],
    exceptionCount: 0,
};

async function runGate(qualityExit) {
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
    mkdirSync(join(cwd, ".reports", "older-report"));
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

    const pushes = [];
    const key = "test-key-not-for-logs";
    const receiver = createServer((request, response) => {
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
        const child = spawn(process.execPath, [ciScript.pathname, "gate"], {
            cwd,
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                GITHUB_ACTIONS: "false",
                GITHUB_EVENT_PATH: "",
                CI_UNIT_SHARDED: "",
                MIMIR_API_KEY: key,
                MIMIR_URL: `http://127.0.0.1:${receiver.address().port}`,
                GITHUB_REPOSITORY: "DuskNotDawn/DSP",
                GITHUB_RUN_ID: "123",
                GITHUB_RUN_ATTEMPT: "2",
                DSP_CI_JOB_ID: qualityExit ? "456" : "",
                RUNNER_NAME: "runner",
                DSP_PIN: "a".repeat(40),
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let log = "";
        child.stdout.on("data", (chunk) => {
            log += chunk;
        });
        child.stderr.on("data", (chunk) => {
            log += chunk;
        });
        const status = await new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("close", resolve);
        });
        assert.ok(!log.includes(key));
        assert.ok(!log.includes("could not submit results"));
        assert.deepEqual(
            pushes.map(({ path }) => path),
            [
                "/api/sindri-results",
                ...(qualityExit ? ["/api/sindri-results"] : []),
                "/api/reports",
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
                attempt: 2,
                ...(qualityExit ? { jobId: 456 } : { runnerName: "runner" }),
                dspPin: "a".repeat(40),
            });
        }
        assert.deepEqual(pushes[0].data.results, result);
        assert.equal(pushes.at(-1).data.report.id, reportId);
        assert.equal(pushes.at(-1).data.cases[0].key, "determinism");
        return { log, status, pushes };
    } finally {
        receiver.close();
    }
}

await test("failed quality still reports unit results and preserves its exit status", async () => {
    const { log, status, pushes } = await runGate(2);
    assert.equal(status, 2);
    assert.equal(pushes[0].data.submissionId, pushes[1].data.submissionId);
    assert.match(log, /^Mimir Sindri submission accepted$/mu);
    assert.match(log, /^Mimir Report submission accepted$/mu);
});

await test("rejected ingest warns and leaves a passing gate green", async () => {
    const { log, status } = await runGate(0);
    assert.equal(status, 0);
    assert.match(log, /Mimir warning: Sindri: Update the DSP pin/u);
    assert.doesNotMatch(log, /^Mimir Sindri submission accepted$/mu);
});
