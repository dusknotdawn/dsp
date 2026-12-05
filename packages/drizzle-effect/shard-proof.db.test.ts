import { readTestWorker } from "@dusk/test-db/worker";
import * as Effect from "effect/Effect";
import { Client } from "pg";
import { expect, test } from "vitest";

test("connects to the shard's disposable worker database", async () => {
    const { database } = Effect.runSync(readTestWorker);
    const client = new Client({ connectionString: database.url });
    await client.connect();
    try {
        expect((await client.query("select 1 as value")).rows).toEqual([
            { value: 1 },
        ]);
    } finally {
        await client.end();
    }
});
