# Shared packages

This repository owns shared test and tooling packages. Products mount it as a git submodule and add `<submodule>/packages/*` to their `pnpm-workspace.yaml`. Packages ship TypeScript source through workspace resolution. Inside a product, run pnpm from the product root, never inside the mounted submodule.

Changes to this repository come from Dusk's Dawn session. Product agents read it and return needed changes to Dusk; products bump their submodule pin once a change lands. Keep product settings, seeds, service tags, and request runners in the product repositories. Products are greenfield: a change replaces the old behavior outright, with no compatibility shims, deprecated aliases, dual code paths or old-format readers, and consumers update to the new API when they bump the pin. Keep each package focused on its approved scope.

A capability one product needs lands in that product. It moves into this repository only when a second product needs it as-is, because shared code built for one caller grows options and policy no other product wants.

Use Node >=26 and pnpm 12.4.2. Run these commands from the repository root:

- `pnpm install`
- `pnpm check`
- `pnpm fmt` or `pnpm fmt:check`
- `heim env run dusk-shared/dev -- pnpm test:unit`
- `heim env run dusk-shared/dev -- pnpm test:db`, with the local test environment set as described in README.md
- `heim env run dusk-shared/dev -- pnpm test`, for both test suites

Test harnesses use only `TEST_DATABASE_URL`. Its role owns the template, can create and drop databases, and can terminate sessions on the template.

Database self-tests may create or modify only `dusk_shared_test` and databases named `dusk_shared_test_*` on localhost:5432, such as worker copies and scenario fixtures. They flush Redis databases from the `REDIS_URL` index upward; point it at a dedicated Redis. Credentials stay outside tracked files. Product owners handle changes in their repositories; shared-package work belongs here.

## How we work here

- Every product's CI and packages pin DSP, so a change here lands in every repo on its next bump. Don't escalate a call the code or this file already settles. Batch related work into few slices: one per feature or per round of fixes. An orchestrator splits tool work into at most a few large slices.
- DSP is internal tooling. Build the smallest change that works, with focused tests. Review for real bugs: wrong behavior, leaked secrets, broken safety rules and crashes. Skip product-grade polish.
- A change that alters behavior updates the doc that owns that behavior in the same commit or PR. The table below names each owner.
- Run whole-suite checks such as `pnpm test` once at the end of a large change, not between steps.

## Read before you touch

| Topic                                                                  | Read first                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------- |
| Mounting DSP in a product, commands, test environment                  | [README](README.md)                                     |
| `sindri quality`, import-graph checks, counted exceptions              | [Sindri](packages/sindri/README.md)                     |
| `mimir.json`, the `.reports/` folder contract                          | [Test artifacts](packages/test-artifacts/README.md)     |
| Vitest and Playwright reporters, journeys                              | [Test reporters](packages/test-reporters/README.md)     |
| Worker databases, Redis claims, table resets, Vitest presets           | [Test DB](packages/test-db/README.md)                   |
| Request, cookie and TOTP helpers, fakes, SvelteKit test-route guards   | [Test browser](packages/test-browser/README.md)         |
| Deterministic clock and ID layer                                       | [Test Effect](packages/test-effect/README.md)           |
| Property checks, replay commands, boundary probes                      | [Test property](packages/test-property/README.md)       |
| Drizzle and raw SQL on one Effect transaction                          | [Drizzle Effect](packages/drizzle-effect/README.md)     |
| Agent doctrine shipped to products: stack rules, review, approvability | [Shared agent docs](docs/agent/README.md) and its pages |
| CI jobs, the reusable workflow, change selection                       | [CI checks](#ci-checks) below                           |

## CI checks

Expect `ci / gate`, `ci / db`, `ci / browser-shard (<i>)`, and `ci / browser` on PR updates and pushes to integration branches. Only `ci / browser` reports the combined browser outcome. With `unit-shards` above 1, CI also runs `ci / unit-shard (<i>)` and `ci / unit`. With `db-shards` above 1, CI runs `ci / db-shard (<i>)` and `ci / db` summarizes them. Draft PRs skip the browser plan, shards, and combined check. Gate, DB, and enabled unit shards still run. Callers must set the `pull_request` types to `[opened, synchronize, reopened, ready_for_review]` so marking a PR ready starts browser checks. DSP calls the reusable workflow from the same commit on `ubuntu-24.04-arm`, with `main` as its integration branch. New PR updates cancel superseded runs.

- `pnpm ci:gate` has a 20-minute limit. DSP runs Sindri quality and unit self-tests outside `@dusk/test-reporters`. When `CI_UNIT_SHARDED=1`, callers run their static checks here and skip the unit stage.
- `pnpm ci:unit` receives `CI_UNIT_SHARD=<i>/<N>` and passes it to each package's Vitest run as `--shard=<i>/<N>`. A shard can contain no test files in a small package. Write reports or a result marker to `ci-reports/unit/`. The workflow adds the command outcome and uploads that directory as `unit-results-<i>`. `ci / unit` summarizes the command outcomes and requires every shard job to succeed and every artifact to arrive.
- `pnpm ci:db` runs in parallel with the gate, with a 30-minute limit. With `db-shards: 1`, `ci / db` runs the full suite. Above 1, pass `CI_DB_SHARD=<i>/<N>` to each DB package's Vitest run as `--shard=<i>/<N>`. Each shard prepares and migrates its template on its own disposable Postgres service and gets its own Redis when `postgres: true`.
- DB shard callers write their stage summary to `ci-reports/db/shard-<i>.md`, including a skip reason when tests do not run. The workflow adds `dsp-ci-db-result-<i>.txt` with the command outcome and uploads the entire directory as `db-results-<i>`. `ci / db` requires every shard and artifact and includes each available stage summary even after failures.
- `pnpm ci:browser` receives `CI_BROWSER_SHARD=<i>/<N>` and writes its report to `ci-reports/browser-blob/`. Each shard uploads that directory as `browser-blob-<i>` even when tests fail. DSP shards the `@dusk/test-reporters` Vitest self-tests, which run Playwright fixtures in Chromium and use Playwright's ffmpeg to record clips.
- `pnpm ci:browser:merge` receives every artifact's files in `ci-reports/browser-blob/` and writes the browser job summary. Use distinct report filenames across shards because the workflow downloads them into one directory. `ci / browser` requires every report artifact, a successful result from every shard, and a successful merge. The merge script still runs after a failed shard or missing artifact and can summarize the reports that arrived.

Package changes select the changed packages and their dependents. Workspace changes run every check across the workspace. Every shard must write at least one report file, even on a Markdown-only skip. Write a result marker with the skip reason when there are no reports. An empty or missing report directory fails the shard. DSP skips dependency installation and tests for Markdown-only changes and writes result markers for the enabled shards.

DSP's gate writes Sindri JSON to `ci-reports/sindri.json` alongside the human log. Each selected workspace unit or DB suite writes a Mimir report under `.reports/`. The browser shard reports the outer `test-reporters-browser` self-test suite. Its nested Playwright fixture reports stay local. A failed gate check still runs the selected unit suites.

Grant `actions: read`, `contents: read`, and `id-token: write` on the caller job that invokes reusable CI. Gate and the DB, unit, and browser jobs run caller code with `contents: read` only. Producing jobs upload `mimir.json`, `ci-reports/sindri.json`, and `.reports/` when present, including after a failed test command.

Only `ci / submit Mimir results` gets OIDC. It runs on a GitHub-hosted runner and checks out the reusable workflow's DSP commit. DSP runs this job on pushes to `main` and skips it on its own PRs because its same-commit call follows the PR commit. Other repositories call the workflow with their approved DSP SHA. The pinned Infisical action uses the `ci` identity with audience `infisical-ci` to read `MIMIR_CI_INGEST_KEY` from `infra/prod`. The workflow passes it as `MIMIR_API_KEY` to the submitter. Keep the key out of GitHub Actions secrets and caller inputs. The optional `mimir-url` input accepts the production URL `https://mimir.emetaline.com`.

Infisical checks the caller's repository owner ID and the DSP reusable workflow ref. The identity has Viewer access to `infra`. Store only CI values in `infra`. The current `job_workflow_ref` pattern covers historical DSP revisions. GitHub's [OIDC claims](https://token.actions.githubusercontent.com/.well-known/openid-configuration) identify the reusable workflow and its commit, with a run-specific `check_run_id`.

The submitter reads the repository and run ID from the GitHub context. The Actions API supplies producer job IDs, run attempts, and runner names. The artifact name matches the producer's attempt and `job.check_run_id`. Archives contain result data. Mimir joins it to the producing GitHub job.

The submitter retries transient Mimir failures. Rejected results, missing archives, and submission errors add a GitHub warning and a job summary line with the job or artifact and the error. The optional submission job stays green. Rerun the submission job in Actions to submit retained archives again. Replays use the producing jobs' original attempts and Sindri submission IDs. Artifact uploads use the repository's retention settings.

Sindri runs `node --test scripts/ci.test.mjs` in the gate to check submission and stage outcomes against a loopback receiver. Run it directly with Node and Python 3 to check the CI wiring. [Mimir issue #9](https://github.com/dusknotdawn/mimir/issues/9) tracks acceptance.

Callers supply `runner` and `postgres`. If `postgres-image` is omitted or empty, it defaults to `postgres:18`, which matches production. Use it to select a Postgres image with extensions the caller needs. `browser-shards`, `unit-shards`, and `db-shards` default to 1 and accept integers from 1 to 256, the GitHub matrix limit. DSP uses 1 for all three. With `postgres: true`, gate, DB, unit shards, and browser shards each get their own loopback Postgres and Redis 7 through `TEST_DATABASE_URL` and `REDIS_URL`. The caller's root scripts install locked dependencies, select packages, and run tests. Product callers pin `.github/workflows/reusable-ci.yml` and the DSP submodule to the same DSP commit in one change.

Use Conventional Commits: `type(scope): imperative summary`, under 72 characters. For meaningful changes, add a blank line and bullets stating what changed and why. Commit messages contain the subject and, when needed, the change bullets. An implementer working under the `implementor` skill may commit, push, open PRs and merge them. Other agents need owner authorization before committing or pushing.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
