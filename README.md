# R2Studio

R2Studio connects AI work assignments to execution contracts, verification evidence and human review.

![Live R2Studio dashboard: an operator adds a comment and pauses a fictional carton-label issue](docs/media/dashboard-demo.gif)

*Local dashboard capture, 17 seconds: open a fictional issue, add an operator note, pause it, and reopen its saved history. Providers off; no agents executing.*

**Stack** · TypeScript · React 19 and Vite · Express 5 · PostgreSQL 17 · Docker Compose

## What it does

Operators assign issues with acceptance criteria and execution contracts. The scheduler checks whether work may start, and the Korean-language dashboard shows work status, reports and review history.

## Why I built it

A ticket and an agent's completion claim alone do not identify the version that a reviewer verified. R2Studio keeps the verification target tied to the issue. The related [Agent Group showcase](https://github.com/yang-ung/agent-group-showcase) illustrates team definition, capabilities and staffing policy; R2Studio focuses on the evidence for individual issue execution and review.

## Key features

- **Versioned contracts.** File scope, tools, delivery mode, limits, rollback instructions and escalation owner are bound to a revision digest.
- **Checkout decisions.** The scheduler checks dependencies, policy and runner capability before reserving work.
- **Two delivery modes.** Evidence-only work can use a staged workspace; candidate-required work needs a sealed receipt bound to the issue, run and contract.
- **Review on the same target.** The reviewer reruns registered checks against the pinned builder target and verifier image; final approval requires the proper role.
- **Inspectable history.** The dashboard and API expose contracts, operator comments, checkpoints and verification records.

## Demo result

![R2Studio issue activity after reloading: paused status and both the operator note and hold reason](docs/media/issue-result.png)

The two fictional warehouse issues were created through the UI in a fresh database. In the recording, the operator selects the carton-label issue, adds a note and moves it from **대기 (Todo)** to **보류 (Paused)**. Its activity view shows the note and hold reason. A fresh browser context and page reload confirmed the paused state and both comments persisted; the contract remained at revision 1. All agent policies were deterministic and paused. This is real operator work, not simulated agent completion.

## Architecture

```mermaid
flowchart TD
    UI["React dashboard or API client"] --> API["Express API · membership and role checks"]
    API --> DB[("PostgreSQL · issues, contracts and evidence")]
    DB --> W["Worker scheduler · claim and check contract"]
    W -->|preflight blocked| CP["Record blocker and next action"]
    CP --> DB
    W -->|admitted| RT["Configured runtime · proposes work and status"]
    RT --> W
    W -->|request verification| VR["Runner · verify staged or sealed target"]
    VR -->|batch results| W
    W -->|pin passing builder target| DB
    DB --> RW["Reviewer worker · rerun pinned target"]
    RW --> VR
    UI -->|review decision| API
```

## Technical highlights

**The model proposes a result.** The worker selects a deterministic, OpenAI Responses, Codex or HTTP runtime. Code in the worker and API decides which transitions to persist. For the verified delivery path, a builder pass opens review. The final approval route checks for a current passing reviewer batch. [Worker](src/worker/worker.ts) · [Runtime adapters](src/worker/runtime.ts) · [Review gate](src/server/issue-verification.ts)

**The database carries the boundary across requests.** API requests and worker ticks use separate database roles and transaction-local company context. Migrations define row-level policies and bind issue records to their company. The dashboard’s password login sets an HTTP-only session cookie scoped to the API. [Database implementation](src/server/db.ts) · [Security model](docs/SECURITY.md)

## Getting started

For a dashboard tour on a fresh checkout, use Docker with Compose and OpenSSL. These commands start the web service and its API, database, migration and bootstrap dependencies. The worker and optional runner have separate entry points.

```sh
export R2STUDIO_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export R2STUDIO_WEB_PASSWORD="$(openssl rand -hex 16)"
export R2STUDIO_BUILD_REVISION="$(git rev-parse --short HEAD)"
export R2STUDIO_EXPECTED_BUILD_REVISION="$R2STUDIO_BUILD_REVISION"
docker compose -p r2studio-tour up --build -d web
```

Open `http://127.0.0.1:5174/login` and enter the value of `R2STUDIO_WEB_PASSWORD` from your shell. To stop the tour while keeping its database volume, run `docker compose -p r2studio-tour down`. The host development path uses `npm ci`, role provisioning, migrations and separate `npm run api`, `npm run web` and `npm run worker` processes. [Development guide](docs/DEVELOPMENT.md) · [Operations guide](docs/OPERATIONS.md)

## Project status

Version 0.1.0 is a prototype. The host-side audit ran a clean install, typecheck, build and an offline scheduler checkout: a synthetic change requiring a candidate writer was blocked before its first run because that writer was unavailable. The browser demo separately verifies the operator workflow. The database/API integration suite passed 43 of 44 tests. The failing case resumed an issue with a one-failure budget and observed an additional runtime invocation. The current checkout logic applies a floor of three to its failure and iteration limits. The local audit covered Compose configuration; GitHub CI also passed the actual Docker runner and Compose readiness E2E checks, then reproduced the same integration failure. Live model execution and successful candidate writing or applying were not demonstrated. [Integration tests](test/integration.test.ts) · [Runner implementation](src/runner/verification-batch-executor.ts)

## License and privacy

The repository has no top-level license. The vendored Agency Agents snapshot carries its own MIT license. The media use a disposable database, fictional warehouse tasks and a local-only session. [Third-party notices](docs/THIRD_PARTY.md)
