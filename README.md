# R2Studio

R2Studio gives operators a way to see what an AI worker was asked to change, which version it checked, and who approved the result.

![Terminal recording of a packing-list issue moving from todo to blocked when the candidate writer is unavailable](docs/media/issue-checkout.gif)

**Stack** · TypeScript · React 19 and Vite · Express 5 · PostgreSQL 17 · Docker Compose

## What it does

An operator creates an issue with an assignee, acceptance criteria and an execution contract. A background worker checks whether it can start. The Korean-language dashboard exposes the resulting checkpoints, work products and review history. One issue can therefore explain both a delivered change and a decision to stop before execution.

## Why I built it

A ticket can describe the desired result, and an agent can report that it finished. A reviewer still needs to know which files were checked. If the workspace has changed since the builder ran, a passing check today may say little about the earlier result. R2Studio keeps the builder’s verification target with the issue so a reviewer can check that same version.

The related Agent Group showcase illustrates an earlier question in the workflow — how to define a team, its capabilities and its staffing policy. R2Studio picks up at the individual issue, where a specific change needs evidence and a review decision. [Agent Group’s public source snapshot](https://github.com/yang-ung/agent-group-showcase)

## Key features

- **Versioned contracts.** Each issue records its file scope, tools, delivery mode, limits, rollback instructions and escalation owner. Revisions carry a digest that can be checked during review.
- **Checkout decisions.** The worker checks dependencies, agent policy and runner availability. A failed preflight can leave a blocker and a next action before it reserves a run.
- **Two delivery modes.** An evidence-only issue can use a staged workspace. A change marked `candidate_required` needs a sealed candidate receipt tied to the issue, run and contract.
- **Review on the same target.** The reviewer reruns the registered checks against the builder’s pinned target and verifier image. Approval also requires an authenticated owner or reviewer.
- **An inspectable history.** The issue activity view brings together contract revisions, checkpoints, work products and per-criterion verification results.

## Demo

The GIF is a continuous terminal session against the local Express API, PostgreSQL and scheduler. The synthetic request asks for a print stylesheet for a warehouse packing list. The API creates the issue as `todo`. At checkout the worker finds that the required candidate writer is unavailable. The issue becomes `blocked`, with `candidate_writer_unavailable` in its checkpoint and **zero heartbeat runs**.

The shell helpers submit JSON to `POST /api/issues` and read the issue list and activity endpoints. All agent policies used the deterministic runtime. External providers were disconnected. The demo ends at the checkout decision, before any stylesheet is written.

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

Version 0.1.0 is a prototype. The host-side audit ran a clean install, typecheck, build and the offline checkout shown above. The database/API integration suite passed 43 of 44 tests. The failing case resumed an issue with a one-failure budget and observed an additional runtime invocation. The current checkout logic applies a floor of three to its failure and iteration limits. The local audit covered Compose configuration only. Live model execution and Docker runner jobs were outside the recorded workflow. [Integration tests](test/integration.test.ts) · [Runner implementation](src/runner/verification-batch-executor.ts)

## License and privacy

The repository has no top-level license. The vendored Agency Agents snapshot carries its own MIT license. The recording uses a disposable database, a fabricated task and a local-only session. [Third-party notices](docs/THIRD_PARTY.md)
