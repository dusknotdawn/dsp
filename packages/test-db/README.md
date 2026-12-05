# Test database helpers

`@dusk/test-db` gives each Vitest worker its own copy of a migrated Postgres template and, optionally, its own Redis database. It also resets tables between tests and counts queries. Products own migrations, seeds, settings and Redis configuration.

Add it as a `workspace:*` development dependency.

| Entry point                  | What it is                                                          |
| ---------------------------- | ------------------------------------------------------------------- |
| `@dusk/test-db`              | Reset, worker copies, resource claims, Redis commands, query counts |
| `@dusk/test-db/vitest`       | `dbPreset`, `unitPreset` and `externalPreset` config data           |
| `@dusk/test-db/global-setup` | The global setup `dbPreset` runs                                    |
| `@dusk/test-db/setup`        | The per-worker setup file `dbPreset` runs                           |
| `@dusk/test-db/worker`       | `TestWorker` service and `workerLayer`                              |

## Environment

- `NODE_ENV=test`.
- `TEST_DATABASE_URL`: the migrated template. It must be a loopback `postgres://` or `postgresql://` URL with no query or fragment, naming a database whose name has a `test` segment, such as `app_test`. Its role owns the template, can create and drop databases, and can signal sessions on the template and its worker copies. Grant `pg_signal_backend` if test clients use other non-superuser roles. Postgres may hide query text and state for other roles unless the reset role has `pg_read_all_stats`.
- `REDIS_URL`: optional. A plaintext `redis://` loopback URL with a database index above zero. Point it at a Redis instance used only for tests, because setup flushes every database it claims.
- `TEST_DB_LANE`: optional. Letters, digits and underscores. Give each concurrent run that shares a template a distinct lane.

A target that breaks these rules fails with `TestTargetError` before any connection opens.

## Vitest wiring

Migrate the template once, then run Vitest with:

```ts
import { dbPreset } from "@dusk/test-db/vitest";
import { mergeConfig } from "vitest/config";

export default mergeConfig(dbPreset, {
    test: { setupFiles: ["./test/setup.ts"] },
});
```

`dbPreset` runs `*.db.test.ts` files in forked workers with 30-second timeouts. Its global setup copies the template once per worker. Its setup file then points `TEST_DATABASE_URL` and `DATABASE_URL` at the worker's copy, and `REDIS_URL` at the worker's Redis database. Load product settings in a later setup file or in the tests. Effect tests can provide `workerLayer` and yield `TestWorker` for the worker's descriptors.

Worker copies are named `<template>_<lane or default>_w<VITEST_POOL_ID>`, hashed when longer than 63 bytes. Teardown drops them. Setup or teardown failure enters Vitest's error state as "Global Setup Error" or "Global Teardown Error" and exits nonzero. After a killed run, drop its worker copies and run `ALTER DATABASE "<template>" ALLOW_CONNECTIONS true` before retrying.

`unitPreset` runs `*.test.ts` and excludes DB and external tests. `externalPreset` runs `*.external.test.ts` with a 30-second timeout.

## Reset between tests

```ts
import { resetTestDb } from "@dusk/test-db";
import { Effect } from "effect";
import { beforeEach } from "vitest";

beforeEach(() =>
    Effect.runPromise(
        resetTestDb({
            keepTables: ["migration_history"],
            afterReset: (db) =>
                db
                    .query("INSERT INTO public.reference (id) VALUES ('fixed')")
                    .pipe(Effect.asVoid),
        }),
    ),
);
```

`resetTestDb` truncates every public table except `keepTables`, with `RESTART IDENTITY CASCADE`, in one transaction. `beforeReset` and `afterReset` run inside that transaction, so a failure rolls back all of it. A cascade into a kept table or another schema fails the reset. Deadlocks retry up to three times.

The reset checks the worker-copy name and the database comment set at creation. On a confirmed worker copy it first waits up to one second for table locks, capped by `lockTimeoutMs`. If it times out, it rolls back, then cancels and terminates the other client sessions on that database. It logs each termination with the PID, state, age in seconds and up to 200 characters of the last query. After the sessions disconnect, it retries with `lockTimeoutMs` (default 15,000). A reset on a plain test database waits `lockTimeoutMs` without signalling sessions.

If cleanup or the retry fails, the lock timeout error reports the open transactions and any cleanup failure. A session `idle in transaction` usually means the product leaked a transaction.

## Lower-level API

- `targetFromEnv` reads the environment above. `assertTestTarget(input)` validates a target and yields `{ database, url }`.
- `createWorkerDatabases({ target, count, lane?, setup? })` makes `count` copies in the caller's scope. `setup` runs once under the template lock, before copying, and creates the template from `template0` when missing. Make it repeatable, because it also runs against an existing template.
- `createWorkerDatabaseGroup(options[])` does the same for several templates, in declaration order.
- `createTestResources({ target, count, lane?, setup?, databases? })` adds Redis claims and extra databases per worker, and yields `{ lane, workers }`. Claims lock Redis indexes through Postgres advisory locks, flush each database before use and again on release, and fail with `Only N of M Redis databases are free` when the instance runs out.
- `redisCommands(url, commands)` runs a batch of commands on one Redis database and closes the connection. It fails with `TestRedisError`.
- `testResourceCause(cause)` turns an Effect cause into an error for a Promise-based runner hook.

## Query counts

`createQueryRecorder()` returns `{ logger, measure }`. Pass `logger` as Drizzle's logger, then yield `measure(operation)` to get `{ value, queries }`. It counts statements only, never SQL or parameters. Nested and concurrent measurements count separately. Counts depend on the driver: node-postgres logs transaction statements, postgres-js may omit BEGIN and SAVEPOINT.
