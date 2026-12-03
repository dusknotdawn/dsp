# Test artifacts

`@dusk/test-artifacts` owns two contracts: the product's `mimir.json` and the report folder each test run writes under `.reports/`. The [reporters](../test-reporters/README.md) write reports through this package. Add it as a `workspace:*` development dependency only where product code reads or writes reports directly.

## `mimir.json`

Put `mimir.json` at the product root. The reporters find it by walking up from the runner's root directory, unless the reporter's `projectRoot` option names the folder.

```json
{
    "$schema": "./packages/dusk-shared/packages/test-artifacts/mimir.schema.json",
    "project": "example",
    "name": "Example",
    "groups": [
        { "name": "logic-unit", "kind": "unit" },
        { "name": "logic-db", "kind": "db" },
        { "name": "journeys", "kind": "browser" }
    ],
    "modules": [
        { "id": "billing", "name": "Billing", "globs": ["tests/**/billing-*"] },
        { "id": "account", "name": "Account", "globs": ["tests/**/account-*"] }
    ]
}
```

- `project` and `name` are nonempty strings.
- `groups` lists at least one test command. Each has a unique `name` and a `kind` of `unit`, `db` or `browser`. Vitest reports into `unit` and `db` groups, Playwright into `browser` groups.
- `modules` is required and may be empty. Each module has a unique `id` matching `^[a-z0-9][a-z0-9-]*$`, a `name` and at least one file glob. The id `other` is reserved: a test file no module matches belongs to `other`. The first matching module wins, so order modules from most specific to broadest.
- Unknown fields fail. `$schema` is optional and only helps the editor.

Name modules after product areas a user recognizes, and keep `other` small.

`mimirConfig` is the Effect Schema codec. Decode with `Schema.decodeUnknownSync(Schema.fromJsonString(mimirConfig), { onExcessProperty: "error" })`. After editing the codec, regenerate the JSON Schema with `pnpm --filter @dusk/test-artifacts generate:schema`.

## The report folder

Each run writes `.reports/<id>/`. Add `.reports/` to the product's `.gitignore`.

| File           | Contents                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------- |
| `report.json`  | Run metadata and totals. Rewritten whole on each change, so a reader never sees half of it. |
| `cases.jsonl`  | One test attempt per line, appended as attempts finish                                      |
| `attachments/` | Screenshots, traces, clips and coverage summaries, under generated names                    |
| `.lock`        | The writer's pid while the run is open                                                      |

The id is `<yyyymmdd>-<hhmmss>-<kind>-<4 random chars>`, in UTC. The kind is `unit`, `db`, `browser`, or `recording` for a browser run with `DUSK_RECORD=1`.

`report.json` holds:

- `project` and `projectName` come from `project` and `name` in `mimir.json`.
- `id`, optional `note`, `startedAt` and `endedAt` (null while running).
- `status`: `running`, `passed`, `failed` or `interrupted`. A run fails when any case failed or any run-level error was recorded.
- `source`: Git `sha`, `branch`, `dirty`, commit `subject` and `author`, and `pr` when `GITHUB_REF` names a pull request. `dirty` ignores `.reports/`.
- `scope`: the report `kind`, selected `groups` and `files`, and the full `command`.
- `planned` when the runner knows the count at start, `modules` as they were at start, run-level `errors`, coverage `attachments`, and `totals` of `passed`, `failed`, `flaky` and `skipped`.

Each line of `cases.jsonl` is one attempt: `key`, `title` (describe path then test name), `file`, `module`, `attempt` (from 1), `outcome` (`passed`, `failed` or `skipped`), `durationMs`, optional `error` (`message`, `stack`, `location`), and `attachments`. Journey attempts add `actors` and `steps`, where each step has `actor`, `title`, `startedAt`, `durationMs` and `outcome`.

An attachment is a `screenshot` or `trace` with an optional `actor`, or a `clip` with an `actor` and its `startedAt`. Paths start with `attachments/`.

## Read a report

```ts
import { readReport } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";

const { report, cases } = await Effect.runPromise(
    readReport(".reports/20261201-101500-unit-a1b2").pipe(
        Effect.provide(NodeServices.layer),
    ),
);
```

`readReport(dir)` folds attempts into cases. A case keeps its last attempt and lists the earlier ones in `attempts`. A case that passed after a failed attempt reads as `flaky`. While a run is `running`, `readReport` checks the writer's pid. If the writer is gone, the report reads as `interrupted`. The reader skips a partial last line left by a crash mid-append.

`readReport` fails with `ReportReadError`, whose message names the file and the problem: unreadable or invalid `report.json`, an invalid pid in `.lock`, or an invalid line in `cases.jsonl`.

## Write a report

The reporters cover Vitest and Playwright. Use `openReport` only for a runner they do not cover.

```ts
const writer =
    yield *
    openReport({
        root: projectRoot,
        project: "example",
        projectName: "Example",
        modules: [],
        kind: "unit",
        groups: ["logic-unit"],
        files: ["src/amount.test.ts"],
        command: "pnpm test:unit",
    });
yield *
    writer.append({
        key: "src/amount.test.ts > adds",
        title: ["adds"],
        file: "src/amount.test.ts",
        module: "other",
        attempt: 1,
        outcome: "passed",
        durationMs: 3,
        attachments: [],
    });
yield * writer.close();
```

The writer has `append(attempt)`, `attach({ kind, source } | { kind, body, extension })` which returns the attachment path, `error(error)` for a run-level failure, and `close({ interrupted? })`. A call after `close` fails. `openReport` needs `FileSystem` and `Path` and fails with `ReportWriteError` when Git, the filesystem or validation fails.

The exports are `mimirConfig`, `report`, `reportCase`, `attempt`, `attachment`, `reportError`, `reportId`, `reportKind`, `readReport`, `openReport`, `ReportReadError`, `ReportWriteError`, and the types `MimirConfig`, `Report`, `Case`, `Attempt`, `Attachment` and `ReportError`.
