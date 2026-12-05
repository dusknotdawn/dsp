import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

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
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}

const job = process.argv[2];
if (job !== "gate" && job !== "db" && job !== "browser")
    throw new Error(`Unknown CI job: ${job}`);

const base = comparisonBase();
const changes = base ? changedPaths(base) : undefined;
const codeChanges = changes?.filter((path) => !path.endsWith(".md"));
if (codeChanges?.length === 0) {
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

run("pnpm", "install", "--frozen-lockfile");
if (job === "browser") {
    run("pnpm", "exec", "turbo", "test:browser", "--log-order=stream", ...scope);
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
        run("createdb", "--maintenance-db", database.href, "dusk_shared_test");
        database.pathname = "/dusk_shared_test";
        process.env.TEST_DATABASE_URL = database.href;
    }
    process.env.NODE_ENV = "test";
    if (job === "gate") {
        run("pnpm", "quality");
        run("pnpm", "test:unit", ...scope, "--filter=!@dusk/test-reporters");
    } else {
        run("pnpm", "test:db", ...scope);
    }
}
