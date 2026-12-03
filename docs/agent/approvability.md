# Approvability

Hold these PR classes for Dusk. Each one can cause harm a revert can't undo.

- Authority, tenant and session code, because a gap exposes protected data or actions the moment it ships.
- Schema, migrations and data retention, because a bad change can make stored facts unreadable or delete them.
- Production deploy configuration, because a merge to the deploy branch ships to users immediately.

Everything else merges on reviewer approval. Dusk's grilling passes over recent work catch what review missed.

Repo-specific additions live in `.agents/review/approvability.md` as path rules, because the repo knows where its sensitive decisions live. The general reviewer follows the [review policy revision rule](review.md#run-path-bound-checks). Before publishing review success, the reviewer decides whether the diff matches a hold. For a match, the reviewer applies the `hold` label and posts a one-line reason on the PR before publishing success. The implementer's merge gate stops on `hold` until Dusk removes the label, so the decision stays with Dusk.
