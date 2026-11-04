# Architecture and adaptation

The client is React/TypeScript. An Express service owns SQLite persistence, ingestion, metadata projections, identity review, retrieval, and exports. SQLite WAL supports the intended single-host deployment; this is not a distributed database design.

## Evidence model

Source observations describe what a provider reported. They are retained separately from normalized metadata and later decisions. A person-name candidate is not a verified identity. Verification uses corroborating evidence and an author fingerprint so that a link does not silently survive a materially changed author list.

Version links preserve each manifestation while choosing a canonical Library entry. Strong title, author, and abstract agreement can link a preprint and later article; ambiguous pairs remain separate and explicit rejections are respected. Author counts and linked lists deduplicate by canonical paper across retained manifestations.

Institutional inclusion requires evidence attached to a named author. Funding alone, an unspecified paper-level affiliation, or a name-only directory candidate does not establish institutional authorship. Current role, historical membership, and alumni evidence are separate concepts.

Metadata workers maintain projections so ordinary reader requests do not resolve identities or repeat expensive enrichment. SQLite indexes and canonical-ID queries keep the Library and network aligned. Graph rendering may select a subset of links to limit density; a visible node total still refers to that author's full filtered Library set.

## Adaptation map

| Area | Starting points | Work required for another institution |
| --- | --- | --- |
| Data model | `server/db.mjs`, `server/metadata-projector.mjs` | Review schema, retention, and migration needs. |
| Source adapters | `server/sources.mjs`, `server/harvest.mjs` | Set source coverage, contact identity, rate limits, and permissions. |
| Directory | `server/import-appcost.mjs`, `server/directory-context.mjs` | Replace the expected directory schema and map your own stable person IDs. |
| Institutional evidence | `server/identity*.mjs`, `server/audit-affiliations.mjs`, `server/harvest.mjs` | Review institution aliases, domains, evidence rules, and ambiguity handling. |
| Roles and history | `server/role-clusters.mjs`, `server/alumni.mjs` | Replace DIR-specific role and departure rules with your own verified evidence. |
| Versions | `server/preprint*.mjs` | Validate matching thresholds on your own reviewed pairs. |
| Graph and Library | `server/app.mjs`, `src/components/CoauthorNetwork.tsx` | Preserve filter parity and canonical counts when adapting queries. |
| Presentation | `src/App.tsx`, `src/components/`, `vite.config.ts` | Replace branding, fixed Highlights examples, and the `/nichd-pub/` route consistently. |

These are code entry points, not a claim that a single configuration switch makes the project institution-neutral. Test changes with known positive, negative, and ambiguous examples. Do not infer identity, employment, eligibility, or external funding classification from names alone.

## Public release boundary

This repository contains code, contracts, synthetic fixtures, and inspectable document-layout source. Runtime databases, cached provider responses, collected files, personal directories, production reports, deployment scripts, and credentials are excluded. The optional geography reference is built by the operator. Screenshots show only the synthetic fixture server.

The publication check rejects common private artifact types and machine-specific locations. Secret scanning and human review remain necessary: no filename rule can prove that arbitrary text is safe to publish.
