#!/usr/bin/env bun
import { parseArgs } from "node:util";

import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Effect, Exit } from "effect";

import { ConfigError, loadSindriConfig } from "./index.ts";
import { runQuality } from "./quality.ts";

const help = `Usage: sindri quality [--changed [--base <ref>] | --staged] [--json]

Check the Git workspace with Oxfmt, Oxlint, Knip and configured checks.
--changed  Select changed and untracked paths. The base defaults to HEAD.
--staged   Select paths staged in Git.`;

class UsageError extends Error {}

function options(args: string[]) {
    const [command, ...flags] = args;
    if (command === "--help" || command === "-h") return { help: true } as const;
    if (command !== "quality")
        throw new UsageError("Expected sindri quality. Run sindri --help.");
    const { values } = parseArgs({
        args: flags,
        options: {
            json: { type: "boolean" },
            help: { type: "boolean", short: "h" },
            changed: { type: "boolean", default: false },
            staged: { type: "boolean", default: false },
            base: { type: "string" },
        },
    });
    if (values.changed && values.staged)
        throw new UsageError("--changed and --staged cannot be combined");
    if (values.base !== undefined && !values.changed)
        throw new UsageError("--base requires --changed");
    if (values.base?.trim() === "") throw new UsageError("--base requires a ref");
    return values;
}

const main = Effect.fnUntraced(function* (args: string[]) {
    const json = args.includes("--json");
    const result = yield* Effect.gen(function* () {
        const flags = yield* Effect.try({
            try: () => options(args),
            catch: (cause) =>
                new UsageError(
                    cause instanceof Error ? cause.message : String(cause),
                ),
        });
        if (flags.help) {
            console.log(help);
            return 0;
        }
        const { changed, staged, base } = flags;
        const context = yield* loadSindriConfig();
        const report = yield* runQuality(context, {
            changed,
            staged,
            ...(base === undefined ? {} : { base }),
        });
        if (json) console.log(JSON.stringify(report));
        else {
            for (const item of report.diagnostics) {
                console.log(
                    `${item.file}:${item.line} [${item.tool}/${item.rule}] ${item.message}`,
                );
                if (item.importChain)
                    console.log(`  ${item.importChain.join(" -> ")}`);
            }
            for (const { name, code, output } of report.commandViolations) {
                console.log(`[${name}/exit] Exited with code ${code}`);
                if (output) console.log(output);
            }
            for (const { tool, message } of report.toolFailures)
                console.error(`Tool failure [${tool}] ${message}`);
            console.log(
                `${report.diagnostics.length + report.commandViolations.length} violations, ${report.toolFailures.length} tool failures`,
            );
            console.log(`Ran: ${report.checks.join(", ")}`);
        }
        if (report.toolFailures.length > 0) return 2;
        return report.diagnostics.length > 0 ||
            report.commandViolations.length > 0
            ? 1
            : 0;
    }).pipe(
        Effect.catch((error) =>
            Effect.sync(() => {
                if (json) {
                    const details =
                        error instanceof ConfigError
                            ? {
                                  code: error.code,
                                  message: error.message,
                                  file: error.file,
                                  path: error.path,
                              }
                            : {
                                  code:
                                      error instanceof UsageError
                                          ? "USAGE_ERROR"
                                          : "EXECUTION_ERROR",
                                  message: error.message,
                              };
                    console.log(JSON.stringify({ error: details }));
                } else console.error(error.message);
                return 2;
            }),
        ),
    );
    return result;
});

BunRuntime.runMain(
    main(process.argv.slice(2)).pipe(Effect.provide(BunServices.layer)),
    {
        disableErrorReporting: true,
        teardown(exit, onExit) {
            if (Exit.isSuccess(exit))
                onExit(typeof exit.value === "number" ? exit.value : 2);
            else if (Cause.hasInterruptsOnly(exit.cause)) onExit(130);
            else {
                console.error(Cause.pretty(exit.cause));
                onExit(2);
            }
        },
    },
);
