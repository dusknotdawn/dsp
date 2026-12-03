import { Effect, type FileSystem } from "effect";
import picomatch from "picomatch";

import { runCommand } from "./command.ts";
import { ConfigError } from "./config-error.ts";
import type { Diagnostic } from "./config.ts";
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
    const commands = (config.quality.commands ?? []).map(
        ({ name, command: [executable, ...args] }) => ({
            name,
            task: runCommand(executable, args, { cwd: root }),
        }),
    );
    const settled = yield* Effect.all(
        [
            ...analyzers.map(({ name, task }) =>
                task.pipe(
                    Effect.result,
                    Effect.map((result) => ({
                        kind: "analyzer" as const,
                        name,
                        result,
                    })),
                ),
            ),
            ...commands.map(({ name, task }) =>
                task.pipe(
                    Effect.result,
                    Effect.map((result) => ({
                        kind: "command" as const,
                        name,
                        result,
                    })),
                ),
            ),
        ],
        { concurrency: 4 },
    );
    const diagnostics: Diagnostic[] = [];
    const commandViolations: { name: string; code: number; output: string }[] =
        [];
    const toolFailures: { tool: string; message: string }[] = [];
    for (const { kind, name, result } of settled) {
        if (result._tag === "Failure") {
            const error = result.failure;
            if (error instanceof SourceConfigError)
                return yield* new ConfigError(
                    error.message,
                    configFile,
                    error.path,
                    error,
                );
            toolFailures.push({ tool: name, message: error.message });
        } else if (kind === "analyzer") {
            diagnostics.push(...result.success);
        } else if (kind === "command") {
            const { code, stdout, stderr } = result.success;
            if (code !== 0)
                commandViolations.push({
                    name,
                    code,
                    output: [stdout.trim(), stderr.trim()]
                        .filter(Boolean)
                        .join("\n"),
                });
        }
    }
    const exceptions = config.quality.exceptions ?? [];
    // Every tool sees every file, so exceptions apply to the whole result
    // first; a partial run then only narrows what it reports.
    const findings = applyExceptions(
        diagnostics.sort(locationOrder),
        exceptions,
        (rule) => !toolFailures.some(({ tool }) => tool === rule.split("/")[0]),
    ).filter((item) => !partial || selectedSet.has(item.file));
    return {
        diagnostics: findings.sort(locationOrder),
        commandViolations,
        toolFailures,
        exceptionCount: exceptions.length,
        checks: settled.map(({ name }) => name),
    };
});
