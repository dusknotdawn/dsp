import { createHash } from "node:crypto";

import { Effect, type FileSystem } from "effect";
import picomatch from "picomatch";

import { commandFailure } from "./command-diagnostics.ts";
import { runCommand } from "./command.ts";
import { ConfigError } from "./config-error.ts";
import type { Diagnostic, KeyedDiagnostic } from "./config.ts";
import type { SindriContext } from "./contracts.ts";
import { applyExceptions } from "./exceptions.ts";
import { selectFiles, workingFiles } from "./file-selection.ts";
import { checkGraph } from "./graph-checks.ts";
import { SourceConfigError } from "./layers.ts";
import { deadCode, formatFiles, lintFiles } from "./native-tools.ts";

const locationOrder = (a: Diagnostic, b: Diagnostic) =>
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.rule.localeCompare(b.rule);

const sindriCheck = { name: "sindri", checkKey: "builtin:sindri" };

export const runQuality = Effect.fnUntraced(function* (
    { root, file: configFile, config }: SindriContext,
    options: { changed: boolean; staged: boolean; base?: string },
) {
    const working = yield* workingFiles(root);
    const selected = yield* selectFiles(root, working, options);
    const selectedSet = new Set(selected);
    const partial = options.changed || options.staged;
    const source = config.source;
    const graphEnabled =
        source &&
        (source.exports ||
            source.layers?.length ||
            source.owners?.length ||
            source.restricted?.length);
    const generated = picomatch(source?.generated ?? [], { dot: true });

    const analyzers: {
        name: string;
        task: Effect.Effect<
            Diagnostic[],
            { message: string },
            FileSystem.FileSystem
        >;
    }[] = [
        { name: "oxfmt", task: formatFiles(root, working.files) },
        { name: "oxlint", task: lintFiles(root, working.files) },
        { name: "knip", task: deadCode(root) },
        ...(graphEnabled
            ? [
                  {
                      name: "sindri",
                      task: checkGraph(
                          root,
                          source,
                          working.files.filter((file) => !generated(file)),
                      ),
                  },
              ]
            : []),
    ];
    const occurrences = new Map<string, number>();
    const commands = (config.quality.commands ?? []).map(
        ({ name, format, command }) => {
            const digest = createHash("sha256")
                .update(JSON.stringify([name, command, format ?? null]))
                .digest("hex");
            const occurrence = (occurrences.get(digest) ?? 0) + 1;
            occurrences.set(digest, occurrence);
            const [executable, ...args] = command;
            return {
                name,
                checkKey: `command:${digest}:${occurrence}`,
                format,
                task: runCommand(executable, args, { cwd: root }),
            };
        },
    );
    const settled = yield* Effect.all(
        [
            ...analyzers.map(({ name, task }) =>
                task.pipe(
                    Effect.result,
                    Effect.map((result) => ({
                        kind: "analyzer" as const,
                        name,
                        checkKey: `builtin:${name}`,
                        result,
                    })),
                ),
            ),
            ...commands.map(({ name, checkKey, format, task }) =>
                task.pipe(
                    Effect.result,
                    Effect.map((result) => ({
                        kind: "command" as const,
                        name,
                        checkKey,
                        format,
                        result,
                    })),
                ),
            ),
        ],
        { concurrency: 4 },
    );
    const diagnostics: KeyedDiagnostic[] = [];
    const commandDiagnostics: KeyedDiagnostic[] = [];
    const commandViolations: {
        checkKey: string;
        name: string;
        code: number;
        output: string;
    }[] = [];
    const toolFailures: { checkKey: string; tool: string; message: string }[] =
        [];
    for (const item of settled) {
        const { kind, name, checkKey, result } = item;
        if (result._tag === "Failure") {
            const error = result.failure;
            if (error instanceof SourceConfigError)
                return yield* new ConfigError(
                    error.message,
                    configFile,
                    error.path,
                    error,
                );
            toolFailures.push({ checkKey, tool: name, message: error.message });
        } else if (kind === "analyzer") {
            for (const diagnostic of result.success)
                diagnostics.push({ ...diagnostic, checkKey });
        } else if (result.success.code !== 0) {
            const failure = commandFailure(
                root,
                name,
                item.format,
                result.success,
            );
            for (const diagnostic of failure.diagnostics)
                commandDiagnostics.push({ ...diagnostic, checkKey });
            commandViolations.push({ ...failure.violation, checkKey });
        }
    }
    const exceptions = config.quality.exceptions ?? [];
    // Apply exceptions before narrowing analyzer findings to the selected files.
    const findings = applyExceptions(
        diagnostics.sort(locationOrder),
        exceptions,
        (rule) =>
            !toolFailures.some(
                ({ checkKey }) => checkKey === `builtin:${rule.split("/")[0]}`,
            ),
        sindriCheck.checkKey,
    ).filter((item) => !partial || selectedSet.has(item.file));
    const checkRuns = settled.map(({ name, checkKey }) => ({ name, checkKey }));
    if (exceptions.length > 0 && !graphEnabled) checkRuns.push(sindriCheck);
    return {
        diagnostics: [...findings, ...commandDiagnostics].sort(locationOrder),
        commandViolations,
        toolFailures,
        exceptionCount: exceptions.length,
        checks: settled.map(({ name }) => name),
        checkRuns,
    };
});
