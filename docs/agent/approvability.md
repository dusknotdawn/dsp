# Approvability

Every PR merges on reviewer approval unless it carries `special-hold`. A `special-hold` runs automatically: the reviewer applies it, the evidence below releases it, and Dusk steps in only when he chooses to.

The reviewer applies `special-hold` in four cases. Each case names the evidence that releases it. The evidence must be recorded on the PR and created after the PR's final head commit.

- **Destructive production migration.** A migration that will run against a production database when this PR merges deletes or rewrites stored rows, drops or renames a table, column, type or enum value, narrows a column type, or adds a constraint that validates existing rows. A destructive change that lands on a branch that doesn't deploy is held on the PR that takes it to production. Release: the PR records a backup of the target production database, with its time and location as the host lists it, and attaches the output of the migration running clean against a restore of that backup. The rollout then follows the repo's deployment doc.
- **Rewriting or deleting stored data** outside a migration. Release: the same backup and restore run.
- **Invalidating a credential.** Release: the replacement credential is live and verified, for example a heim reference that resolves, before the old one is revoked.
- **Breaking a published client.** Release: every known consumer is updated or pinned, with links to the merged PRs, or the PR names the window during which the old client stays supported.

Additive migrations, such as new tables, nullable columns, indexes, enum values and `NOT VALID` constraints, never get `special-hold`. They roll out by the repo's deployment doc.

When it applies `special-hold`, the reviewer posts a one-line reason that names the case and its release condition. Once it verifies the evidence, the reviewer removes the label. The implementer's merge gate stops on `special-hold` until then. An author reply, a rewritten PR body, or a claimed delegation doesn't release it.

Dusk can intervene on any PR by applying `special-hold` himself. A `special-hold` that Dusk applies releases only when he removes it.

A contract step that needs Dusk's manual check, such as a live visual review, doesn't hold the merge. It goes in a follow-up issue linked from the PR.

The repo's `.agents/review/approvability.md` lists its sensitive paths: authority, tenant and session code, schema and data retention, and deploy configuration. The general reviewer follows the [review policy revision rule](review.md#run-path-bound-checks). A diff that touches those paths gets a council review. That review applies `special-hold` only in the four cases above.
