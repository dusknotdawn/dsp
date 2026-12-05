import { defineSindriConfig } from "@dusk/sindri";

export default defineSindriConfig({
    project: { name: "dusk-shared-packages" },
    quality: {
        commands: [
            {
                name: "typecheck",
                command: process.env.TURBO_SCM_BASE
                    ? ["pnpm", "check", "--affected"]
                    : ["pnpm", "check"],
            },
            {
                name: "ci-wiring",
                command: ["node", "--test", "scripts/ci.test.mjs"],
            },
        ],
    },
});
