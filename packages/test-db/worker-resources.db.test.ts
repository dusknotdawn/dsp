import { Effect } from "effect";
import { expect, inject, it } from "vitest";

import { redisCommands, resetTestDb } from "./index.ts";
import { openPostgres } from "./postgres.ts";
import { readTestWorker } from "./worker.ts";

it("clones the template and resets mutable tables without affecting another worker", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const current = yield* readTestWorker;
                const other = Object.values(inject("duskTestResources")).find(
                    ({ database }) => database.name !== current.database.name,
                );
                if (other === undefined)
                    throw new Error("Expected a second worker claim");
                expect(process.env.DATABASE_URL).toBe(current.database.url);
                const db = yield* openPostgres(current.database.url);
                const peerDb = yield* openPostgres(other.database.url);

                expect(
                    (yield* db.query("SELECT id FROM public.reference")).rows,
                ).toEqual([{ id: "template-row" }]);
                expect(
                    (yield* db.query("SELECT id FROM public.items")).rows,
                ).toEqual([]);

                const localInsert =
                    "INSERT INTO public.items (name) VALUES ('local') RETURNING id";
                expect((yield* db.query(localInsert)).rows).toEqual([{ id: 1 }]);
                yield* peerDb.query(
                    "INSERT INTO public.items (name) VALUES ('peer')",
                );

                yield* resetTestDb({ keepTables: ["reference"] });
                expect(
                    (yield* db.query("SELECT id FROM public.items")).rows,
                ).toEqual([]);
                expect((yield* db.query(localInsert)).rows).toEqual([{ id: 1 }]);
                expect(
                    (yield* db.query("SELECT id FROM public.reference")).rows,
                ).toEqual([{ id: "template-row" }]);
                expect(
                    (yield* peerDb.query("SELECT name FROM public.items")).rows,
                ).toEqual([{ name: "peer" }]);

                if (current.redis === undefined || other.redis === undefined)
                    throw new Error(
                        "Set REDIS_URL to test dedicated Redis worker claims",
                    );
                yield* redisCommands(current.redis.url, [
                    ["SET", "worker", "local"],
                ]);
                yield* redisCommands(other.redis.url, [
                    ["SET", "worker", "peer"],
                ]);
                expect(
                    yield* redisCommands(current.redis.url, [["GET", "worker"]]),
                ).toEqual(["local"]);
                expect(
                    yield* redisCommands(other.redis.url, [["GET", "worker"]]),
                ).toEqual(["peer"]);
            }),
        ),
    ));
