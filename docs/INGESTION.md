# Ingestion and API boundaries

An empty installation has no institutional corpus. Source adapters and CLI commands are supplied as reusable code; they are not permission to collect or redistribute material.

1. Define the institution and collection scope, including named-author evidence requirements.
2. Adapt the directory importer to your own documented schema. The included AppCost adapter expects specific tables; it does not include or connect to an institutional directory automatically.
3. Configure provider access and contact information. Inspect `server/cli.mjs`, `server/harvest.mjs`, and the source adapters before enabling collection.
4. Review a small controlled sample, including ambiguous names, consortium papers, preprints, and rejected version links.
5. Verify Library totals against node totals using the same filters before operating at scale.

Publication metadata, full text, person identity, institutional evidence, and version decisions are separate layers. Preserve source records when correcting a projection. Do not turn a candidate identity into verified authorship solely to increase recall.

The Express route definitions in `server/app.mjs` are the API reference for this release. `/health` provides a lightweight service check. Library and graph routes provide reader views; directory, review, modification, and bulk export routes require curator access. Do not expose the fixture server as an API service: it bypasses normal access checks for synthetic browser testing.

No stable external API compatibility guarantee is made yet. If building an integration, pin a release and add contract tests for the exact routes and fields you consume. API errors and fixtures must not contain private source records.
