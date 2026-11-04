# Setup and operations

## Local runtime

Use Node.js 24 or later. `npm ci` installs the locked dependencies. `npm run build` builds the client; `npm start` starts the real service. The default `DATA_DIR=./data` contains runtime state and is ignored by Git. Keep a separate instance for demonstrations or tests.

Configure `.env` from the example. All credentials are server-only. Never place them in `VITE_` variables, images, tracked files, browser bundles, or issue reports. The example contains empty credentials and disables AI. The model identifier is a configurable example, not a guarantee of provider access.

`npm run dev` runs the API and Vite together. Use the production build for hosting. The fixture demo is not a deployment target.

## Hosted service

Use a trusted HTTPS reverse proxy and your own network/access controls. Non-loopback binding requires distinct `APP_ACCESS_TOKEN` and `APP_CURATOR_TOKEN`. Reader access and curator edits are separate; people-directory and review routes are curator-only. `APP_PUBLIC_READ` and `APP_PUBLIC_AI` are off by default. Do not enable them without an explicit access and spending policy.

```bash
cp .env.example .env
# Edit .env; set distinct, strong reader and curator tokens.
docker compose build
docker compose up -d
curl --fail http://127.0.0.1:8787/health
```

The container runs as a non-root user, stores state in a named volume, and publishes only a loopback host port. The image installs TeX dependencies for PDF generation; document builds and dependency downloads may take several minutes.

This public source release is not a replacement for an existing institution's private configuration. Never overwrite a working deployment's database or secrets with demo files.

## Geographic reference

Obtain a ROR schema-v2 JSON dump under its applicable terms. Place it in ignored local storage; no automatic download is made by this repository.

```bash
npm run registry:build -- data/ror-v2.json --version YOUR_DUMP_VERSION
```

This creates `server/data/collaborator-ror.sqlite`. Restart the service after building the index; rebuild the container if using Docker. The builder refuses to overwrite an existing index. Preserve the old index when changing versions. It records the supplied version and source SHA-256, selects active organizations, and stores normalized aliases and registry coordinates. Country markers use median registry coordinates, not measured author locations. Ambiguous matches remain unresolved. A missing reference produces `reference_unavailable`; it does not prevent Library or coauthor use.

When the reference is absent, geography work remains queued rather than caching missing matches as completed evidence. Build the reference before ingestion where possible. Changing an established reference version also requires a reviewed rebuild of geographic projections; restarting alone does not invalidate existing matches.

## AI and collection

AI requires explicit configuration and a provider key. Validate the selected model in your own account. Budget and token controls live in the database; retain that ledger across restarts and restores. No paid indexing schedule is enabled by the README setup. Read the CLI implementation before running bulk ingestion, embedding, or archive commands; those can contact external services, spend money, or fetch files.

`npm start` runs metadata and version workers. Collection scheduling is a separate command. Source-specific credentials, licensing, and rate limits remain the operator's responsibility.

## Word and PDF

Word layout is stored as inspectable OOXML source, without an external template dependency or automatic field-update request. Page numbering remains a native field. PDF export uses XeLaTeX; local installations need `xelatex` and compatible TeX packages/fonts. The Dockerfile installs the required TeX family. Test representative final exports in your target viewer; package tests alone cannot establish native Word rendering or prompt behavior.

## Backups and rollback

Use a SQLite-consistent backup, not a live copy of only the main database while WAL writes continue. Review `server/backup.mjs` and supply an access-controlled destination. Back up collected files, configuration, source evidence, and the AI ledger according to your retention policy. Keep them outside GitHub.

For upgrades, pin a reviewed tag, back up state, build the image, start it, and check health plus your own acceptance cases. To roll back code, select your previously tested tag and rebuild/restart. Do not restore an older database over a current AI ledger or newer evidence without a reviewed recovery plan. Schema compatibility must be assessed before rollback; there is no universal destructive rollback command.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `node:sqlite` unavailable | Use a supported Node.js version. |
| Empty Library | The real app starts empty; use the fixture demo or configure ingestion. |
| No geographical matches | Build and mount the optional registry index, then restart. |
| PDF unavailable | Install the TeX runtime or use the supplied container. |
| Hosted startup rejected | Set distinct reader/curator tokens and check the bind address. |
| AI unavailable | Check explicit enablement, key/model access, and the retained spending ledger. |

Do not paste raw logs, tokens, documents, or databases into public issue reports. Reduce failures to synthetic examples.
