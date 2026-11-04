# nichd-lib

**A research library that keeps papers, people, and collaboration claims tied to evidence.**

[![CI](https://github.com/felizvida/nichd-lib/actions/workflows/ci.yml/badge.svg)](https://github.com/felizvida/nichd-lib/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/felizvida/nichd-lib)](https://github.com/felizvida/nichd-lib/releases)

Turn publication metadata into a searchable library and an explainable coauthor network. Preserve source observations, distinguish a person from a name match, and count a preprint and its journal version as one canonical paper when the evidence supports linking them.

This is an independent, reusable software release. It is not an official NIH or NICHD product and does not imply institutional endorsement. The application retains NICHD-specific terminology and policies; adapting it to another institution requires policy changes, not just a new logo.

![The Library interface using synthetic test records](docs/images/library-demo.png)

*Synthetic demonstration. No institutional database, personnel directory, publication collection, ranking report, credentials, or deployment configuration is included.*

## What it does

| Capability | Why it matters |
| --- | --- |
| Searchable Library | Filter publication metadata and inspect the evidence behind a record. |
| Canonical publication versions | Retain preprint and journal history without double counting the same research. |
| Evidence-aware author identity | Separate candidates, verified links, and unresolved conflicts; preserve provenance. |
| Coauthor network | Search authors, focus on neighbours, inspect shared papers, and follow counts back to the Library. |
| Recent publications and exports | Apply explicit eligibility rules and produce structured Word/PDF output. |
| Optional research assistance | Combine lexical and vector retrieval with citation-linked AI answers and spending controls. |
| Curator workflows | Review identity and inclusion evidence while keeping reader and curator permissions distinct. |

## Try the synthetic demo

Requires **Node.js 24 or later** and npm. Python 3 is used for release checks and optional registry preparation.

```bash
git clone https://github.com/felizvida/nichd-lib.git
cd nichd-lib
npm ci
npm run build
npm run demo
```

Open **http://127.0.0.1:8788/nichd-pub/**. The demo uses an in-memory database, synthetic records, and simulated AI responses. It resets on restart and needs no API keys. Its fixture server simulates curator access: use it only on loopback, never as a hosted service.

The Highlights view contains visibly labelled synthetic examples, including placeholder identifiers. It is a design demonstration, not a live ranking pipeline.

## Run with your own data

```bash
cp .env.example .env
npm run build
npm start
```

Open **http://127.0.0.1:8787/nichd-pub/**. This starts an empty persistent library. Configure your own source access, directory adapter, inclusion policy, and credentials before collecting records. AI is disabled by default. Starting the app does not start the separate daily collector or archive CLI; background metadata/version workers may process existing queued records.

- [Setup, hosting, backups, and troubleshooting](docs/OPERATIONS.md)
- [Architecture, evidence model, and institutional adaptation](docs/ARCHITECTURE.md)
- [Data ingestion and API boundaries](docs/INGESTION.md)
- [Contributing and validation](CONTRIBUTING.md)

## How the pieces fit

![Coauthor network and publication timeline using synthetic records](docs/images/coauthor-demo.png)

```mermaid
flowchart LR
  A[Publication sources] --> B[Immutable source observations]
  D[Your directory adapter] --> E[Identity evidence and review]
  B --> E
  B --> V[Canonical versions]
  E --> P[Persistent metadata projections]
  V --> P
  P --> L[Library filters]
  P --> G[Coauthor graph]
  P --> R[Retrieval and optional AI]
  L --> X[Curator exports]
```

**One paper count, one traceable list.** An author's node total is the number of distinct canonical papers associated with that author under the selected filters. A shared-paper edge is the intersection for its two authors. These are different quantities: a neighbour may have 12 total papers and share only 3 with the focused author. Large-author papers contribute to totals; graph edge selection can limit visual density without reducing those totals.

```mermaid
flowchart LR
  P[Preprint] --> C[Canonical paper A]
  J[Journal article] --> C
  C --> A[Author One: 2 papers]
  C --> B[Author Two: 1 paper]
  Q[Canonical paper B] --> A
  A ---|1 shared paper| B
```

## Reuse in a similar project

The useful building blocks are the source/version model, fingerprint-bound identity evidence, canonical counting, SQLite projections, review boundaries, and regression fixtures. The current institutional eligibility and role rules are deliberately specific. See the [adaptation map](docs/ARCHITECTURE.md#adaptation-map) before using this as a generic institutional repository.

Geographic matching is optional and requires a separately obtained ROR v2 reference dump. The repository contains the index-building algorithm, not the registry or a collaboration snapshot. Until configured, geographical matches are unavailable; Library and coauthor counts remain available. Registry locations describe organizations, not a person's current workplace.

## Development

```bash
npm run dev
npm run lint
npm test
npm run build
npx playwright install chromium
npm run test:browser
npm run check:public
```

The tests use fixtures. Passing them establishes software behavior, not scientific validity, complete identity coverage, or suitability for clinical decisions. Some browser suites are opt-in; PDF export requires the TeX tools described in the operations guide.

## License and attribution

Apache License 2.0; see [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md). Publication metadata, full text, directory records, and externally supplied reference datasets retain their own rights and access terms. The code license does not grant rights to those materials.

For citation metadata, see [CITATION.cff](CITATION.cff). Contributions and reproducible issue reports are welcome; please use synthetic examples and keep private data out of GitHub.
