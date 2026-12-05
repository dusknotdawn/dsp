import { spawnSync } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdtempDisposableSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const apiKey = process.env.MIMIR_API_KEY;
delete process.env.MIMIR_API_KEY;

const browserReports = "ci-reports/browser-blob";
const reportJobs = {
    browser: { directory: browserReports, variable: "CI_BROWSER_SHARD" },
    unit: { directory: "ci-reports/unit", variable: "CI_UNIT_SHARD" },
    db:
        process.env.CI_DB_SHARD === undefined
            ? undefined
            : {
                  directory: "ci-reports/db",
                  variable: "CI_DB_SHARD",
                  summary: true,
              },
};

function writeShardResult(report, shard, result) {
    mkdirSync(report.directory, { recursive: true });
    if (report.summary) {
        const [index] = shard.split("/");
        writeFileSync(
            `${report.directory}/shard-${index}.md`,
            `## DB shard ${shard}\n\n${result}\n`,
        );
    } else {
        const name = shard.replace("/", "-of-");
        writeFileSync(
            `${report.directory}/dsp-shard-${name}.result`,
            `${result}\n`,
        );
    }
}

function mergeBrowserResults() {
    const markerName = /^dsp-shard-([1-9]\d*)-of-([1-9]\d*)\.result$/;
    const markers = existsSync(browserReports)
        ? readdirSync(browserReports).filter((file) => markerName.test(file))
        : [];
    const expected = Number(markers[0]?.match(markerName)?.[2] ?? 0);
    const complete =
        expected > 0 &&
        markers.length === expected &&
        markers.every((file) => {
            const [, index, total] = file.match(markerName);
            return Number(index) <= expected && Number(total) === expected;
        });
    const results = markers.map((file) =>
        readFileSync(`${browserReports}/${file}`, "utf8")
            .split("\n", 1)[0]
            .trim(),
    );
    const passed = results.filter((result) => result === "passed").length;
    const skipped = results.filter((result) => result === "skipped").length;
    const failedShards = markers
        .filter((_, index) => !["passed", "skipped"].includes(results[index]))
        .map((file) => {
            const [, index, total] = file.match(markerName);
            return `${index}/${total}`;
        });
    const summaryLines = [
        "## Browser self-tests",
        `${passed} passed, ${skipped} skipped, ${failedShards.length} failed.`,
    ];
    if (!complete) {
        summaryLines.push(
            expected > 0
                ? `Expected results from all ${expected} browser shards. Found ${results.length} result markers.`
                : "No browser shard results were uploaded.",
        );
    }
    if (failedShards.length > 0) {
        summaryLines.push(`Failed shards: ${failedShards.join(", ")}.`);
    }
    const summary = `${summaryLines.join("\n\n")}\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    }
    if (failedShards.length > 0 || !complete) process.exitCode = 1;
}

function comparisonBase() {
    if (!process.env.GITHUB_EVENT_PATH) return;
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const base = event.pull_request?.base.sha ?? event.before;
    // Turbo compares from the merge base. Run everything if that differs from the event base.
    if (
        /^[a-f0-9]{40}$/.test(base) &&
        spawnSync("git", ["merge-base", "--is-ancestor", base, "HEAD"]).status ===
            0
    ) {
        return base;
    }
}

function changedPaths(base) {
    const diff = spawnSync(
        "git",
        ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"],
        {
            encoding: "utf8",
        },
    );
    if (diff.status === 0) return diff.stdout.split("\0").filter(Boolean);
}

function run(command, ...args) {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) console.error(result.error.message);
    return result.status ?? 1;
}

function readShard(variable) {
    const shard = process.env[variable] ?? "1/1";
    const [index, count] = shard.split("/").map(Number);
    if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || index > count) {
        throw new Error(`Invalid ${variable}: ${shard}`);
    }
    return shard;
}

function vitestArgs(shard) {
    const reporter = fileURLToPath(new URL("ci-reporter.mjs", import.meta.url));
    return [
        "--",
        "--reporter=default",
        ...(process.env.GITHUB_ACTIONS === "true"
            ? ["--reporter=github-actions"]
            : []),
        `--reporter=${reporter}`,
        ...(shard === "1/1" ? [] : [`--shard=${shard}`, "--passWithNoTests"]),
    ];
}

const job = process.argv[2];
if (job === "browser:merge") {
    mergeBrowserResults();
    process.exit(process.exitCode ?? 0);
}
if (!["gate", "db", "browser", "unit"].includes(job)) {
    throw new Error(`Unknown CI job: ${job}`);
}

const report = reportJobs[job];
const shard = report ? readShard(report.variable) : "1/1";

const base = comparisonBase();
const changes = base ? changedPaths(base) : undefined;
const codeChanges = changes?.filter((path) => !path.endsWith(".md"));
if (codeChanges?.length === 0) {
    if (report) writeShardResult(report, shard, "skipped\nMarkdown-only changes");
    console.log(
        "No code changes. Skipping CI dependency installation and checks.",
    );
    process.exit(0);
}

const packageChanges = codeChanges?.every((path) => {
    const [directory, name] = path.split("/");
    return (
        directory === "packages" &&
        name &&
        existsSync(`packages/${name}/package.json`)
    );
});
const scope = packageChanges ? ["--affected"] : [];
if (packageChanges) {
    process.env.TURBO_SCM_BASE = base;
    process.env.TURBO_SCM_HEAD = "HEAD";
}

if (report) writeShardResult(report, shard, "failed");
const installStatus = run("pnpm", "install", "--frozen-lockfile");
if (installStatus !== 0) process.exit(installStatus);

let pushResults;
if (apiKey) {
    try {
        const { startMimirPush } = await import("./ci-mimir.mjs");
        pushResults = startMimirPush(apiKey);
    } catch {
        console.warn("Mimir warning: could not initialize result submission");
    }
} else if (process.env.GITHUB_ACTIONS === "true" || process.env.MIMIR_URL) {
    console.warn("Mimir warning: MIMIR_API_KEY is missing");
}

let status = 0;
async function stage(args, sindriFile) {
    const result = run("pnpm", ...args);
    status ||= result;
    await pushResults?.(sindriFile);
}

if (job === "browser") {
    await stage([
        "exec",
        "turbo",
        "test:browser",
        "--log-order=stream",
        ...scope,
        ...vitestArgs(shard),
    ]);
} else {
    // Gate tools such as Knip load the DB Vitest configs, which require the test database URL.
    if (process.env.GITHUB_ACTIONS === "true") {
        const database = new URL(process.env.TEST_DATABASE_URL);
        if (
            database.protocol !== "postgresql:" ||
            database.host !== "localhost:5432" ||
            database.pathname !== "/ci_test"
        ) {
            throw new Error("DSP requires the disposable CI Postgres service");
        }
        const databaseStatus = run(
            "createdb",
            "--maintenance-db",
            database.href,
            "dusk_shared_test",
        );
        if (databaseStatus !== 0) process.exit(databaseStatus);
        database.pathname = "/dusk_shared_test";
        process.env.TEST_DATABASE_URL = database.href;
    }
    process.env.NODE_ENV = "test";
    if (job === "db") {
        await stage([
            "test:db",
            "--continue=always",
            ...scope,
            ...vitestArgs(shard),
        ]);
    } else {
        if (job === "gate") {
            using results = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-"));
            const file = join(results.path, "sindri.json");
            await stage(["quality", "--json-file", file], file);
        }
        if (job === "unit" || process.env.CI_UNIT_SHARDED !== "1") {
            await stage([
                "test:unit",
                "--continue=always",
                ...scope,
                "--filter=!@dusk/test-reporters",
                ...vitestArgs(shard),
            ]);
        }
    }
}

if (report && status === 0) writeShardResult(report, shard, "passed");
process.exitCode = status;
