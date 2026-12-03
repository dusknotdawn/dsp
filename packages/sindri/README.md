# Sindri

`@dusk/sindri` runs the product's quality gate: `sindri quality`. It runs the product's own oxfmt, oxlint and Knip config, Sindri's import-graph checks and the product's commands, then applies counted exceptions and reports one result.

Sindri ships no lint rules, formatter settings, Knip config or tsconfig. The product owns `.oxfmtrc.json`, `.oxlintrc.json`, its Knip config and its TypeScript config. Sindri bundles the oxfmt, oxlint (with the type-aware backend) and Knip binaries it runs.

## Setup

Mount the shared packages as described in the [root README](../../README.md), then:

```sh
pnpm add -Dw '@dusk/sindri@workspace:*'
```

Add a root script `"quality": "sindri quality"`. With Turborepo, register `"//#quality": { "cache": false }`. Never make a command in `quality.commands` call `sindri quality`, because that recurses.

For a pre-commit hook, put `pnpm exec sindri quality --staged` in an executable `.githooks/pre-commit` and add `git config core.hooksPath .githooks` to the product's `prepare` script.

## Config

Sindri imports `sindri.config.ts` from the Git root, even when run from a nested directory.

```ts
import { defineSindriConfig } from "@dusk/sindri";

export default defineSindriConfig({
    project: { name: "my-product" },
    source: {
        // Ordered from highest to lowest. Same-layer imports are allowed.
        layers: [
            { name: "transport", files: ["apps/**"] },
            { name: "modules", files: ["packages/logic/modules/**"] },
            { name: "domains", files: ["packages/logic/domains/**"] },
            { name: "core", files: ["packages/logic/core/**"] },
        ],
        owners: ["packages/logic/domains/*", "packages/logic/modules/*"],
        restricted: [{ module: "$env/**", allow: ["packages/settings/**"] }],
        generated: ["packages/dusk-shared/**", "**/.svelte-kit/**"],
        exports: true,
    },
    quality: {
        commands: [
            { name: "typecheck", command: ["pnpm", "check"] },
            {
                name: "svelte-check",
                command: ["pnpm", "--filter", "app", "exec", "svelte-check"],
            },
        ],
        exceptions: [
            {
                rule: "oxlint/typescript/no-unsafe-type-assertion",
                files: { "src/codec.ts": 2 },
                reason: "Runtime boundary decoded by the caller.",
            },
        ],
    },
});
```

`project.name` is required. `source` and `quality` are optional. Unknown keys fail.

### `source`: import-graph checks

The graph checks run only when `source` sets `layers`, `owners`, `restricted` or `exports: true`. Paths are repository-relative globs. Sindri parses imports with `oxc-parser` and resolves them with `oxc-resolver`, so tsconfig path aliases and package `exports` resolve the way the build does.

| Setting      | Finding                    | Rule                                                                                                                                                                                                            |
| ------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layers`     | `sindri/layer-direction`   | A file may import its own layer or a lower one. `mayImport` lists higher layers a layer may also import. A test file may import any layer inside its own package. A file matching two layers is a config error. |
| `owners`     | `sindri/owner-cycle`       | Each directory matching a glob is an owner. Sindri flags every import that joins a cycle between owners, at its own line. A file inside two owners is a config error.                                           |
| `restricted` | `sindri/restricted-module` | Only files matching `allow` may import a module matching `module`.                                                                                                                                              |
| `exports`    | `sindri/exports`           | An import into another workspace package must go through that package's `exports` map.                                                                                                                          |

`generated` lists files the graph checks skip. Sindri reads no imports from them, and the layer, owner and exports checks ignore imports into them.

### `quality.commands`

Each entry has a `name` and a `command` argument array. Sindri runs each command once from the Git root, with no shell, in every mode. A nonzero exit is a violation reported as `[<name>/exit]` with the command's output. Put typechecks, `svelte-check`, `astro check` and code generation checks here.

Commands always check the whole product, even in `--changed` and `--staged` runs, and exceptions cannot cover them.

### `quality.exceptions`

An exception is `{ rule, files, reason }`. `rule` is the finding's `tool/rule`, such as `oxlint/eslint/no-restricted-imports`, `knip/exports` or `sindri/layer-direction`. `files` maps exact repository-relative paths to the number of findings allowed in that file. Globs, absolute paths, `.` and `..` segments, empty maps and zero counts are config errors.

The count must match exactly:

- More findings than the count reports every finding for that rule and file, because Sindri cannot tell which ones are new.
- Fewer findings reports `sindri/exception-count`. Lower the count in the change that removes findings, and remove a file once it reaches zero.

Sindri skips the count check for a tool that failed in that run.

## Lint rules belong to the product

Products declare bans in their own `.oxlintrc.json` with `no-restricted-imports`. For example, ban Zod everywhere and the OpenTelemetry SDK outside the observability package:

```json
{
    "options": { "typeAware": true },
    "rules": {
        "no-restricted-imports": [
            "error",
            {
                "paths": [{ "name": "zod", "message": "Use effect/Schema." }],
                "patterns": [
                    { "group": ["zod/*"], "message": "Use effect/Schema." },
                    {
                        "group": [
                            "@opentelemetry/sdk-*",
                            "@opentelemetry/auto-instrumentations-*"
                        ],
                        "message": "Only packages/observability boots the SDK."
                    }
                ]
            }
        ]
    },
    "overrides": [
        {
            "files": ["packages/observability/**"],
            "rules": {
                "no-restricted-imports": [
                    "error",
                    {
                        "paths": [
                            { "name": "zod", "message": "Use effect/Schema." }
                        ],
                        "patterns": [
                            {
                                "group": ["zod/*"],
                                "message": "Use effect/Schema."
                            }
                        ]
                    }
                ]
            }
        }
    ]
}
```

These findings report as `oxlint/eslint/no-restricted-imports`. Type-aware rules such as `typescript/no-unsafe-type-assertion` need `"typeAware": true` in the same file.

## Run

```sh
pnpm exec sindri quality
pnpm exec sindri quality --changed --base main
pnpm exec sindri quality --staged --json
```

| Mode           | Selected files                                                        |
| -------------- | --------------------------------------------------------------------- |
| full (no flag) | Every tracked and untracked, non-ignored file                         |
| `--changed`    | Files changed against `--base` (default `HEAD`), plus untracked files |
| `--staged`     | Files staged in the Git index                                         |

Every mode runs every tool on the whole workspace. Selection only filters which file findings appear, so a broken tool config fails a partial run too. Exceptions apply to the full result before selection narrows it. Sindri ignores `node_modules` and `.codex` directories.

`--changed` and `--staged` cannot be combined. `--base` requires `--changed`. Staged mode reads files from the working tree, so unstaged edits to a staged file are checked as they stand on disk.

## Output and exit codes

Human output prints `file:line [tool/rule] message`, an import chain for graph findings, command violations, tool failures on stderr, a count line and the checks that ran.

`--json` prints one document to stdout:

```json
{
    "diagnostics": [
        {
            "tool": "sindri",
            "rule": "layer-direction",
            "file": "packages/logic/core/example.ts",
            "line": 1,
            "message": "core may not import modules",
            "importChain": [
                "packages/logic/core/example.ts",
                "packages/logic/modules/example.ts"
            ]
        }
    ],
    "commandViolations": [{ "name": "typecheck", "code": 2, "output": "..." }],
    "toolFailures": [],
    "exceptionCount": 1,
    "checks": ["oxfmt", "oxlint", "knip", "sindri", "typecheck"]
}
```

| Exit | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| 0    | Clean, or `--help`                                                                           |
| 1    | Findings or command violations                                                               |
| 2    | A tool failure, a config error, a usage error or a crash. A tool failure wins over findings. |
| 130  | Interrupted by SIGINT or SIGTERM                                                             |

A tool failure means a tool exited unexpectedly or printed a report Sindri could not decode, such as an invalid `.oxlintrc.json`. On exit 2 without a report, `--json` prints `{ "error": { "code", "message", "file"?, "path"? } }`. `code` is `CONFIG_ERROR`, `USAGE_ERROR` or `EXECUTION_ERROR`. A config error names the config file and the field path, such as `<root>/sindri.config.ts:quality.exceptions[0].files: expected at least one counted file`.

## API

`defineSindriConfig(config)` types a config file. `loadSindriConfig(start?)` finds and validates the Git root's config and yields `{ root, file, config }`. `validateSindriConfig(value, file)` validates an in-memory value. Both fail with `ConfigError`. `SindriConfig` is the authoring type. `ValidatedSindriConfig` and `SindriContext` carry decoded defaults.
