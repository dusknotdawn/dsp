import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, type Scope } from "effect";

import { openPostgres, type TestPostgres } from "./postgres.ts";
import {
    assertTestTarget,
    quoteIdentifier,
    TestTargetError,
    withDatabase,
} from "./target.ts";
import {
    createWorkerCopy,
    disconnectSessions,
    isWorkerDatabaseName,
    lockTemplate,
    readTemplateAccess,
    workerCopyComment,
    type WorkerDatabase,
} from "./workers.ts";

export type TestScenario<E = never, R = never> = {
    /** Letters, digits and underscores. Unique per template. */
    name: string;
    /** Files or directories whose contents key the template, such as the migration journal and the builder's module. */
    sources: readonly (string | URL)[];
    /** Seeds a fresh copy of the migrated template. Close every connection it opens. */
    build: (database: WorkerDatabase) => Effect.Effect<void, E, R | Scope.Scope>;
};

const hashes = new WeakMap<object, string>();

function sha(value: string) {
    return createHash("sha256").update(value).digest("hex");
}

const scenarioHash = <E, R>(scenario: TestScenario<E, R>) =>
    Effect.try({
        try: () => {
            const hash = createHash("sha256");
            hash.update(`${scenario.name}\0${scenario.build.toString()}\0`);
            for (const source of scenario.sources) {
                const path =
                    typeof source === "string" ? source : fileURLToPath(source);
                const files = statSync(path).isDirectory()
                    ? readdirSync(path, { recursive: true, encoding: "utf8" })
                          .filter((file) => statSync(join(path, file)).isFile())
                          .sort()
                    : [""];
                hash.update(`source\0${files.length}\0`);
                for (const file of files)
                    hash.update(`${file}\0`)
                        .update(readFileSync(join(path, file)))
                        .update("\0");
            }
            return hash.digest("hex").slice(0, 12);
        },
        catch: () =>
            new TestTargetError({
                message: `Scenario ${scenario.name} has an unreadable source`,
            }),
    });

/** `<template>_s_<scenario>_<hash>`, shortened to leave room for the `_b` build suffix. */
function scenarioTemplateName(template: string, name: string, hash: string) {
    const prefix = `${template}_s_${name}`;
    const full = `${prefix}_${hash}`;
    if (Buffer.byteLength(full) <= 61) return full;
    return `${prefix.slice(0, 61 - 22)}_${sha(prefix).slice(0, 8)}_${hash}`;
}

function scenarioLock(
    db: TestPostgres,
    mode: "lock" | "lock_shared" | "unlock_shared",
    key: string,
) {
    return db.query(
        `SELECT pg_advisory_${mode}(hashtext('dusk-test-db-scenario'), hashtext($1))`,
        [key],
    );
}

const exists = (db: TestPostgres, database: string) =>
    db
        .query("SELECT 1 FROM pg_database WHERE datname = $1", [database])
        .pipe(Effect.map(({ rows }) => rows.length > 0));

/**
 * Replace a worker database with a copy of the scenario template, building the template first when
 * it is missing. Every session on the worker database is terminated.
 */
export const restoreScenario = Effect.fnUntraced(function* <E = never, R = never>(
    scenario: TestScenario<E, R>,
    database: WorkerDatabase,
) {
    yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: database.url,
    });
    if (!/^[a-zA-Z0-9_]+$/.test(scenario.name))
        return yield* new TestTargetError({
            message:
                "Scenario names must contain only letters, digits, or underscores",
        });
    if (!isWorkerDatabaseName(database.name))
        return yield* new TestTargetError({
            message: "Scenarios restore only into worker database copies",
        });
    quoteIdentifier(database.template);
    const cached = hashes.get(scenario);
    const hash = cached ?? (yield* scenarioHash(scenario));
    hashes.set(scenario, hash);
    const name = scenarioTemplateName(database.template, scenario.name, hash);
    const key = `${database.template}/${scenario.name}`;
    const maintenance = withDatabase(database.url, "postgres");

    return yield* Effect.scoped(
        Effect.gen(function* () {
            const db = yield* openPostgres(maintenance);
            // Another run may drop this template between our build and our copy, so retry.
            for (let attempt = 0; attempt < 3; attempt++) {
                yield* scenarioLock(db, "lock_shared", key);
                if (yield* exists(db, name)) {
                    yield* replaceWorkerDatabase(db, name, database);
                    yield* scenarioLock(db, "unlock_shared", key);
                    return;
                }
                yield* scenarioLock(db, "unlock_shared", key);
                yield* buildScenario(scenario, database, name, key, maintenance);
            }
            return yield* new TestTargetError({
                message: `Scenario template ${name} was dropped after each build`,
            });
        }),
    );
});

const replaceWorkerDatabase = Effect.fnUntraced(function* (
    db: TestPostgres,
    source: string,
    database: WorkerDatabase,
) {
    const access = yield* readTemplateAccess(db, database.template);
    const { rows } = yield* db.query<{ comment: string | null }>(
        "SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1",
        [database.name],
    );
    // A missing copy is a restore that failed after its drop.
    if (rows.length && rows[0]?.comment !== workerCopyComment)
        return yield* new TestTargetError({
            message: `${database.name} is not a worker database copy`,
        });
    yield* db.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(database.name)} WITH (FORCE)`,
    );
    yield* createWorkerCopy(db, source, database.name, access);
});

const buildScenario = <E, R>(
    scenario: TestScenario<E, R>,
    database: WorkerDatabase,
    name: string,
    key: string,
    maintenance: string,
) =>
    Effect.scoped(
        Effect.gen(function* () {
            const db = yield* openPostgres(maintenance);
            // Same order as worker setup: the template lock first, then the scenario.
            yield* lockTemplate(db, database.template);
            yield* scenarioLock(db, "lock", key);
            if (yield* exists(db, name)) return;

            const comment = `dusk-test-db scenario ${key}`;
            const { rows: stale } = yield* db.query<{ name: string }>(
                "SELECT datname AS name FROM pg_database WHERE shobj_description(oid, 'pg_database') = $1",
                [comment],
            );
            for (const old of stale)
                yield* db.query(
                    `DROP DATABASE ${quoteIdentifier(old.name)} WITH (FORCE)`,
                );

            const building = `${name}_b`;
            const quoted = quoteIdentifier(building);
            // A build that crashed before its comment leaves no trace for the sweep above.
            yield* db.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
            yield* db.query(
                `CREATE DATABASE ${quoted} TEMPLATE ${quoteIdentifier(database.template)}`,
            );
            yield* Effect.gen(function* () {
                yield* db.query(`COMMENT ON DATABASE ${quoted} IS '${comment}'`);
                yield* Effect.scoped(
                    scenario.build({
                        name: building,
                        url: withDatabase(database.url, building),
                        template: database.template,
                    }),
                );
                // Postgres refuses to copy a template with open sessions.
                yield* db.query(
                    `ALTER DATABASE ${quoted} ALLOW_CONNECTIONS false`,
                );
                yield* disconnectSessions(db, building);
                yield* db.query(
                    `ALTER DATABASE ${quoted} RENAME TO ${quoteIdentifier(name)}`,
                );
            }).pipe(
                Effect.onError(() =>
                    db
                        .query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`)
                        .pipe(Effect.ignore),
                ),
            );
        }),
    );
