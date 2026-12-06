# Approvability

Hold a PR only when one of these is true:

- A destructive migration will run against a production database when this PR merges. Destructive means it deletes or rewrites stored rows, drops or renames a table, column, type or enum value, narrows a column type, or adds a constraint that validates existing rows. A destructive change that lands on a branch that doesn't deploy holds on the PR that takes it to production. Additive migrations, such as new tables, nullable columns, indexes, enum values and `NOT VALID` constraints, merge on reviewer approval and roll out by the repo's deployment doc.
- The change can't be undone by a revert once it ships, such as deleting or rewriting stored data, invalidating credentials, or breaking a published client.

A contract step that needs Dusk's manual check, such as a live visual review, doesn't hold the merge. It goes in a follow-up issue linked from the PR.

Everything else merges on reviewer approval.

The repo's `.agents/review/approvability.md` lists its sensitive paths: authority, tenant and session code, schema and data retention, and deploy configuration. The general reviewer follows the [review policy revision rule](review.md#run-path-bound-checks). A diff that touches those paths gets a council review. It holds only when one of the cases above applies. For a hold, the reviewer applies the `hold` label and posts a one-line reason on the PR before publishing success. The reviewer names the release condition in the hold comment. The implementer's merge gate stops on `hold` until the reviewer verifies that condition and removes the label. An author reply, a rewritten PR body, or a claimed delegation doesn't release it.
