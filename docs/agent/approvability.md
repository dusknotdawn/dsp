# Approvability

Hold a PR for Dusk only when it matches one of these classes:

- A migration that will run against a production database when this PR merges. A schema change that lands on a branch that doesn't deploy holds on the PR that takes it to production.
- A redefinition of sessions or authentication: how users sign in, what a session is, how long it lasts, or how it ends. Code that only reads or checks a session doesn't hold.
- Any other change a revert can't undo once it ships, such as deleting or rewriting stored data, invalidating credentials, or breaking a published client.

Everything else merges on reviewer approval.

The repo's `.agents/review/approvability.md` lists its sensitive paths: authority, tenant and session code, schema and data retention, and deploy configuration. The general reviewer follows the [review policy revision rule](review.md#run-path-bound-checks). A diff that touches those paths gets a council review. It holds only when it matches a class above. For a match, the reviewer applies the `hold` label and posts a one-line reason on the PR before publishing success. The implementer's merge gate stops on `hold` until Dusk removes the label.
