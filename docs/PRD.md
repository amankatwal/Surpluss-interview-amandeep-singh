# Reliable Webhook Processor

A TypeScript-based webhook processing service built for the **Surpluss Full Stack Software Engineer assessment**. It accepts webhook deliveries, persists them before acknowledging the sender, and processes them asynchronously through multiple background workers.

The system is designed to remain consistent when senders retry deliveries, processing fails, workers run concurrently, or a worker container crashes mid-event.

> **Project status:** Use this README as the implementation contract while building. Update the status, commands, configuration names and known limitations to match the code that is actually committed. Do not claim a guarantee or a passing test until it has been verified.

## Contents

- [Goals](#goals)
- [Assessment requirements](#assessment-requirements)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Event lifecycle](#event-lifecycle)
- [Correctness guarantees](#correctness-guarantees)
- [Data model](#data-model)
- [API](#api)
- [Failure simulation](#failure-simulation)
- [Getting started](#getting-started)
- [Demonstration scenarios](#demonstration-scenarios)
- [Testing](#testing)
- [Operations dashboard](#operations-dashboard)
- [Development workflow](#development-workflow)
- [Trade-offs and known limitations](#trade-offs-and-known-limitations)
- [Out of scope](#out-of-scope)
- [Implementation checklist](#implementation-checklist)

## Goals

1. Accept valid webhook events and return `202 Accepted` only after the event has been durably committed to PostgreSQL.
2. Deduplicate deliveries by `eventId`, preserving the first accepted payload.
3. Process events outside the HTTP request lifecycle using at least two independent worker containers.
4. Ensure each successful event produces one row in `processed_orders`.
5. Retry failures using configurable limits and backoff.
6. Recover events left in progress when a worker crashes.
7. Provide a small operations page to inspect event state and processing history.

## Assessment requirements

| Priority | Requirements |
|---|---|
| P0 — Core | Webhook ingestion, durable persistence, first-write-wins deduplication, business-action idempotency, two worker containers, retries, crash recovery, simulation modes, Docker Compose startup and meaningful tests. |
| P1 — Stretch | Attempt history, manual retry with a fresh retry budget, and a Next.js operations page. |
| P2 — Stretch | Submit 500 events in a burst and demonstrate that all eventually reach a terminal state. |

Correctness takes priority over feature count or visual polish.

## Technology stack

The assessment fixes these technologies:

| Layer | Technology | Responsibility |
|---|---|---|
| Language | TypeScript | Backend, worker, frontend and tests |
| Backend API | NestJS | Webhook ingestion and event query/retry endpoints |
| Frontend | Next.js | Operations dashboard |
| Database | PostgreSQL | Durable event store, work coordination, attempt history and business records |
| Local orchestration | Docker Compose | Start the database, API, frontend and at least two workers |

Supporting libraries are implementation choices. A reasonable baseline is Prisma for schema management and normal database access, parameterized SQL for concurrency-sensitive queue claims, DTO validation or Zod for input validation, structured logging, and Jest/Supertest with real PostgreSQL integration tests. Document the exact libraries and versions selected by the repository.

## Architecture

This project uses **PostgreSQL as both the durable event store and the work queue**. A separate queue service such as Redis is not required for the assessment.

```text
Webhook sender
     |
     | POST /webhooks
     v
NestJS API
     |
     | Validate event
     | INSERT ... ON CONFLICT DO NOTHING
     v
PostgreSQL
  - webhook_events
  - processing_attempts
  - processed_orders
     ^                         ^
     | claim / renew / finish  | claim / renew / finish
     |                         |
 Worker A                  Worker B
 (container 1)              (container 2)
     \                         /
      \---- process events ---/
                 |
                 v
       Business processing
                 |
                 v
       PostgreSQL transaction
       - check current claim token
       - insert processed_orders once
       - mark event succeeded
       - finalize attempt

Next.js Operations Dashboard ---> NestJS query/retry endpoints
```

### Ingestion flow

1. The API validates the required event envelope (`eventId`, `type` and `data`).
2. It inserts the event into `webhook_events`, using the unique `event_id` constraint to handle duplicates.
3. The insert uses first-write-wins behavior: a later delivery with the same `eventId` must not overwrite the original payload.
4. The API returns `202 Accepted` after the database commit. A duplicate valid delivery also receives `202`.
5. If the database commit cannot be confirmed, the API must not return `202`.

### Worker coordination

At least two worker containers run the same worker process with distinct worker identifiers. Workers poll PostgreSQL for eligible work and claim one event in a short transaction using `SELECT ... FOR UPDATE SKIP LOCKED`.

An event is eligible when it is:

- `pending`;
- `retry_wait` and its `next_attempt_at` is due; or
- `processing` but its lease has expired.

The claim transaction assigns a worker ID, a new claim/fencing token, and a lease expiry. It also increments the attempt counters and creates an attempt-history row. The transaction commits before the worker performs the potentially slow processing step.

Workers periodically renew their leases while they are actively processing an event. A worker that has lost its lease must not be allowed to finalize the event using a stale claim token.

### Successful processing

The business action and event completion must be coordinated in a PostgreSQL transaction:

1. Verify that the worker still owns the event using its current claim token.
2. Insert the business row into `processed_orders` with `ON CONFLICT (event_id) DO NOTHING`.
3. Mark the event `succeeded` and set `processed_at`.
4. Clear the lease fields.
5. Finalize the corresponding attempt-history row.
6. Commit the transaction.

When a worker is recovering an event, it must check whether the `processed_orders` row already exists before attempting the business insert again. This handles the case where the database transaction committed but the worker died before it observed or logged the result.

## Event lifecycle

| State | Meaning | Next state(s) |
|---|---|---|
| `pending` | Persisted and waiting for a worker | `processing` |
| `processing` | Claimed by a worker under a lease | `succeeded`, `retry_wait`, `permanently_failed`; reclaimable after lease expiry |
| `retry_wait` | A failed attempt is waiting for its retry time | `processing` when due |
| `succeeded` | Business action is durably recorded | Terminal for automatic processing |
| `permanently_failed` | Retry budget for the current retry generation is exhausted | `pending` through manual retry |

```text
pending ----claim----> processing ----success----> succeeded
                           |
                           +----failure, budget left----> retry_wait
                           |                                  |
                           |                                  +----due----> processing
                           |
                           +----failure, budget exhausted----> permanently_failed
                           |                                         |
                           +----lease expires / worker lost          +----manual retry----> pending
                                      |
                                      +----reclaim----> processing
```

All timestamps should be stored in UTC.

## Correctness guarantees

The implementation should enforce these properties in PostgreSQL constraints and transactions, not only through application-level checks.

### 1. Durable acknowledgement

A `202 Accepted` response is sent only after the event has been committed to `webhook_events`. A sender can safely retry when it does not receive an acknowledgement.

### 2. First-write-wins deduplication

`webhook_events.event_id` is unique. Repeated deliveries with the same `eventId` do not create another event row and do not replace the original payload, even when the later payload differs.

### 3. One business-result row per event

`processed_orders.event_id` is unique. The processor uses conflict-safe insertion so concurrent or recovered attempts cannot create duplicate rows for the same event.

The assessed guarantee is **one durable PostgreSQL business row per event**, not universal exactly-once execution of arbitrary external side effects.

### 4. Single valid claim

Workers claim work transactionally with row locking and `SKIP LOCKED`. A claim token fences off stale workers from updating event state after their ownership has expired or been replaced.

### 5. Bounded retries

Retries stop when the configured attempt limit for the current retry generation is exhausted. The event then becomes `permanently_failed` and is no longer automatically claimed.

### 6. Crash recovery

A lease makes abandoned `processing` events reclaimable. When another worker reclaims an expired event, it should finalize the previous unfinished attempt with a result such as `lease_expired`, then begin a new attempt.

### 7. Monotonic attempt history

Attempt numbers continue increasing across manual retries. Manual retry resets only the counter used against the new retry budget; it does not delete or renumber previous attempts.

## Data model

The following is the recommended logical model. The actual migrations and schema in the repository are authoritative.

### `webhook_events`

Stores the first accepted payload and the current processing state.

| Field | Purpose |
|---|---|
| `id` | Internal UUID primary key |
| `event_id` | External event identifier; unique and not null |
| `event_type` | Incoming event type |
| `payload` | Original JSON payload; preserve first accepted value |
| `payload_hash` | Optional fingerprint for detecting different payloads under the same event ID |
| `status` | `pending`, `processing`, `retry_wait`, `succeeded` or `permanently_failed` |
| `received_at`, `updated_at` | Receipt and state-change timestamps |
| `total_attempts` | Monotonically increasing attempt number across retry generations |
| `attempts_in_current_cycle` | Number of attempts consumed in the current retry budget |
| `retry_generation` | Incremented when a manual retry starts a fresh budget |
| `max_attempts` | Retry limit for the current cycle |
| `next_attempt_at` | Earliest time the event can be retried |
| `lease_owner`, `lease_token`, `lease_expires_at` | Worker ownership and fencing information |
| `last_error` | Most recent processing error |
| `processed_at` | Set when the business action commits successfully |

### `processed_orders`

This is the record of real business work performed. Do not reconstruct it from event status or attempt history.

| Field | Purpose |
|---|---|
| `id` | UUID primary key |
| `order_id` | Order identifier from `data.orderId` |
| `event_id` | Unique foreign key to `webhook_events.event_id` |
| `processed_at` | Business action commit timestamp |

**Required constraint:** `UNIQUE(event_id)`.

### `processing_attempts`

Stores the history of worker attempts.

| Field | Purpose |
|---|---|
| `id` | UUID primary key |
| `event_id` | Foreign key to the event |
| `attempt_number` | Monotonically increasing attempt number |
| `retry_generation` | Retry cycle in which the attempt ran |
| `worker_id` | Worker that claimed the event |
| `claim_token` | Token associated with the claim |
| `started_at`, `finished_at` | Attempt start and finish timestamps |
| `result` | For example: `succeeded`, `retry_scheduled`, `permanently_failed` or `lease_expired` |
| `error_message` | Error details, when applicable |

**Required constraint:** `UNIQUE(event_id, attempt_number)`.

## API

The endpoint paths below describe the intended API contract. Keep this section aligned with the routes actually implemented.

### `POST /webhooks`

Accepts a webhook event.

**Request**

```json
{
  "eventId": "evt_123",
  "type": "order.created",
  "data": {
    "orderId": "ORD-1001",
    "customerId": "CUS-42",
    "simulate": "fail_then_succeed:2"
  }
}
```

**New event — `202 Accepted`**

```json
{
  "accepted": true,
  "eventId": "evt_123",
  "duplicate": false
}
```

**Duplicate event — `202 Accepted`**

```json
{
  "accepted": true,
  "eventId": "evt_123",
  "duplicate": true
}
```

A repeated `eventId` must not overwrite the first payload, even when the duplicate has different data.

**Invalid request — `400 Bad Request`**

Malformed JSON or a missing required field should be rejected and not persisted.

**Persistence failure — `5xx`**

Do not return `202` if the database commit fails or its result is unknown.

### Operations endpoints (stretch)

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/events` | List events; support status filtering, event ID search and pagination |
| `GET` | `/events/:eventId` | Return event details and processing-attempt history |
| `POST` | `/events/:eventId/retry` | Manually retry a `permanently_failed` event with a fresh retry budget |

Manual retry should increment `retry_generation`, reset `attempts_in_current_cycle`, retain `total_attempts`, and make the event eligible for processing again.

## Failure simulation

The processor must inspect `data.simulate`. When the field is absent, the default behavior is `ok`.

| Value | Required behavior |
|---|---|
| `ok` | Process successfully and create one `processed_orders` row. |
| `fail_then_succeed:N` | Fail the first `N` attempts by monotonic attempt number, then succeed. If `N` exceeds the retry cap, the event becomes `permanently_failed` when the budget is exhausted. |
| `always_fail` | Fail every attempt and eventually become `permanently_failed`. |
| `slow:N` | Wait `N` seconds, then succeed. Renew the lease while processing. If the worker is killed, normal lease recovery applies. |

The implementation must handle values longer than the lease timeout and retry counts higher than the configured maximum.

## Getting started

### Prerequisites

- Docker Engine
- Docker Compose plugin (`docker compose`)
- Git

Node.js and a package manager are only required for running commands directly on the host; the intended assessment startup path is Docker Compose.

### 1. Clone the repository

```bash
git clone <repository-url>
cd <repository-directory>
```

### 2. Configure environment variables

```bash
cp .env.example .env
```

Review `.env` and set local values as needed. Do not commit real credentials or secrets.

The following are suggested configuration settings; use the exact names defined by the application in `.env.example`:

| Setting | Suggested local default | Purpose |
|---|---:|---|
| `DATABASE_URL` | Compose PostgreSQL URL | Database connection |
| `MAX_ATTEMPTS` | `5` | Maximum attempts per retry generation |
| `BASE_RETRY_DELAY_MS` | `1000` | Initial exponential-backoff delay |
| `MAX_RETRY_DELAY_MS` | `30000` | Backoff delay cap |
| `RETRY_JITTER_FACTOR` | `0.2` | Randomized backoff factor |
| `LEASE_DURATION_MS` | `30000` | Worker claim lease duration |
| `LEASE_HEARTBEAT_INTERVAL_MS` | `10000` | Lease renewal interval |
| `WORKER_POLL_INTERVAL_MS` | `1000` | Delay between empty queue polls |

These values are starting recommendations, not requirements imposed by the assessment. Keep the lease duration comfortably longer than the heartbeat interval.

### 3. Start the application

```bash
docker compose up --build
```

From a clean clone, Docker Compose should start:

- PostgreSQL;
- the NestJS API;
- the Next.js frontend;
- at least two worker containers.

The API and workers should wait for database readiness and migrations before processing. The frontend should handle temporary API unavailability gracefully during startup.

Example local URLs used by the demo commands below:

- API: `http://localhost:3001`
- Operations dashboard: `http://localhost:3000`

Adjust these URLs if the committed Compose configuration uses different ports.

### 4. Check running containers

```bash
docker compose ps
```

Confirm that the API, database, frontend and at least two worker containers are running.

## Demonstration scenarios

These commands assume the API is reachable at `http://localhost:3001`.

### 1. Basic successful event

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-ok-1","type":"order.created","data":{"orderId":"ORD-1001"}}'
```

Expected: `202 Accepted`, followed by eventual `succeeded` state and exactly one matching row in `processed_orders`.

### 2. Duplicate event

Send the same request more than once, including simultaneously. The API should return `202` for every valid delivery. Only one `webhook_events` row should exist for the ID, and only one `processed_orders` row should be created.

```bash
curl -s -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-duplicate-1","type":"order.created","data":{"orderId":"ORD-1"}}'

curl -s -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-duplicate-1","type":"order.created","data":{"orderId":"ORD-DIFFERENT"}}'
```

The stored payload must retain `ORD-1`.

### 3. Temporary failure followed by success

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-retry-1","type":"order.created","data":{"orderId":"ORD-2","simulate":"fail_then_succeed:2"}}'
```

Expected: the first two attempts fail, a later attempt succeeds (provided the retry budget allows it), and one business row exists.

### 4. Permanent failure

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-fail-1","type":"order.created","data":{"orderId":"ORD-3","simulate":"always_fail"}}'
```

Expected: attempts stop at the configured limit, the event becomes `permanently_failed`, and no `processed_orders` row exists.

### 5. Parallel processing

Submit several events with `slow:N` using different event IDs. Inspect worker logs and confirm that different workers process different events during overlapping time windows.

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-slow-1","type":"order.created","data":{"orderId":"ORD-4","simulate":"slow:30"}}'

curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-slow-2","type":"order.created","data":{"orderId":"ORD-5","simulate":"slow:30"}}'
```

### 6. Worker crash and recovery

1. Submit a long-running `slow:N` event.
2. Identify the worker container that claimed it using logs.
3. Kill that worker while it is processing:

```bash
docker compose ps
# Replace <worker-container> with the actual container name or ID.
docker kill <worker-container>
```

4. Confirm that another worker claims the event after the lease expires.
5. Confirm the old attempt is recorded as `lease_expired` (or the equivalent documented result), the event reaches a terminal state, and there is no duplicate business row.

### 7. Burst of 500 events (stretch)

Use a script or test helper to submit 500 unique event IDs concurrently. Record:

- number of accepted responses;
- number of events in terminal states (`succeeded` or `permanently_failed`);
- elapsed time;
- count of duplicate `processed_orders.event_id` values (expected: zero rows from the query below).

Do not infer success from HTTP acceptance alone; wait for and verify terminal processing states.

## Testing

Use real PostgreSQL integration tests for concurrency-sensitive behavior. Unit tests alone or mocked repositories do not prove that row locks and unique constraints behave correctly.

At minimum, tests should cover:

- sequential and simultaneous duplicate webhook delivery;
- different payloads submitted with the same `eventId` (first payload wins);
- a temporary failure that later succeeds;
- permanent failure and retry exhaustion;
- a `fail_then_succeed:N` value greater than the retry cap;
- a `slow:N` duration longer than the lease with heartbeat renewal;
- worker crash and lease-based recovery;
- recovery after the business row has committed;
- manual retry with monotonic attempt numbering;
- independent parallel processing by two workers;
- 500-event burst (stretch).

Run the test, lint and type-check commands defined in the repository's package manifests. Record the exact commands and results here before submission; do not leave placeholder or unverified claims.

### Useful database checks

Run these against the Compose PostgreSQL database using the actual database service and credentials configured in the repository.

```sql
-- Must return zero rows: no event has duplicate business-result rows.
SELECT event_id, COUNT(*)
FROM processed_orders
GROUP BY event_id
HAVING COUNT(*) > 1;

-- Inspect the distribution of event states.
SELECT status, COUNT(*)
FROM webhook_events
GROUP BY status
ORDER BY status;

-- Inspect a particular event's attempt history.
SELECT
  event_id,
  attempt_number,
  worker_id,
  started_at,
  finished_at,
  result,
  error_message
FROM processing_attempts
WHERE event_id = 'evt-retry-1'
ORDER BY attempt_number;
```

## Operations dashboard

The Next.js application is intentionally limited to one internal operations page.

It should provide:

- summary counts for total, `pending`, `processing`, `retry_wait`, `succeeded` and `permanently_failed` events;
- an events table with event ID, type, status, receipt time, attempt count, next retry time and last error;
- an event detail view with the original payload and attempt timeline;
- attempt number, worker ID, start/finish timestamps, result and error details;
- a manual Retry action only for `permanently_failed` events, with a confirmation state;
- loading, empty, error and populated states;
- readable status labels, accessible contrast and responsive layout.

### UI/UX design process

Use **Google Stitch** to design the Operations page before implementing it in Next.js. Treat the Stitch output as the visual and interaction handoff, not as a reason to expand the scope. The final UI must use real API data and must preserve all required states.

## Development workflow

### Visual Studio Code

Use VS Code as the primary development environment for repository navigation, terminal commands, debugging, tests and Git review.

### GitHub Copilot Agent

Use GitHub Copilot in Agent mode as the coding agent. Work in small, reviewable tasks rather than asking it to implement the entire project in one pass.

Suggested task prompt:

```text
Read README.md, docs/PRD.md and the assessment requirements first.
Inspect the relevant source files and tests before changing anything.

Task: <one bounded implementation task>

Constraints:
- Keep TypeScript, NestJS, Next.js and PostgreSQL.
- Preserve eventId first-write-wins behavior and database-enforced uniqueness.
- Preserve atomic worker claims, lease recovery and monotonic attempt history.
- Do not weaken or bypass existing tests.
- Do not introduce unrelated dependencies or features.

Before editing, summarize the plan and expected files to change.
After editing, run relevant checks and report changed files, commands,
results, assumptions and remaining risks. Do not claim a test passed unless
it was executed.
```

Review every generated diff. Be able to explain the SQL constraints, transaction boundaries, claim protocol, retry rules and crash-recovery behavior without relying on the coding agent.

### Google Stitch

Use Stitch for the event list, summary cards, event detail panel and the loading/empty/error states. Implement the approved design as accessible Next.js components. Avoid adding login, user management, billing, notifications or unrelated dashboard sections.

### Suggested repository structure

```text
apps/
  api/                  # NestJS API and domain services
  web/                  # Next.js operations page
  worker/               # Worker bootstrap and polling loop
packages/
  shared/               # Shared TypeScript types and validation schemas
  config/                # Typed environment configuration
database/ or prisma/     # Schema and migrations
tests/
  integration/          # PostgreSQL concurrency and recovery tests
scripts/
  demo-duplicate.sh
  demo-retries.sh
  demo-crash-recovery.sh
  demo-burst.sh
docker-compose.yml
.env.example
README.md
docs/
  PRD.md
```

Adapt this structure to the actual codebase; keep API, worker, domain processing and persistence responsibilities clearly separated.

## Trade-offs and known limitations

1. **At-least-once execution, one database business row.** A lease cannot prove that a paused or partitioned worker has stopped executing. A stale worker may continue local computation after another worker reclaims the event. Claim-token fencing prevents stale database finalization, while the unique `processed_orders.event_id` constraint protects the assessed business row. This does not make arbitrary external side effects exactly-once.
2. **Lease configuration matters.** A worker pause longer than the lease can trigger a reclaim. Heartbeats reduce this risk but cannot eliminate all process pauses or network partitions. Keep lease and heartbeat settings configurable and document the chosen values.
3. **PostgreSQL polling adds query load.** Polling is simple and durable for this assessment, but frequent empty polls create database traffic. Use a modest interval with jitter; consider a notification mechanism only if the measured load justifies it.
4. **Database availability is required for durable acceptance.** If PostgreSQL is unavailable, the API cannot safely acknowledge a new event. It should return a server error rather than a false `202`.
5. **External side effects need their own idempotency.** If the business action later calls another service, use that service's idempotency key or introduce an outbox/inbox design. The local unique constraint only protects this database's row.
6. **No authentication is included.** This is deliberate for the assessment and is not a production security posture.

Record any implementation-specific limitations here, including failure modes discovered during testing.

## Out of scope

- Authentication, user management and role-based access control;
- cloud infrastructure, Terraform and deployment pipelines;
- notifications or alert delivery;
- complex event schema registry or unrelated business workflows;
- extensive visual polish beyond a clear and usable operations page.

## Implementation checklist

Use this checklist during development and update it as work is completed and verified.

- [ ] Clean-clone `docker compose up` starts PostgreSQL, API, frontend and at least two workers.
- [ ] Valid webhook is persisted before the API returns `202`.
- [ ] Duplicate deliveries return `202` and preserve the first payload.
- [ ] Concurrent duplicate deliveries create one event row.
- [ ] Successful processing creates one `processed_orders` row per event ID.
- [ ] Two workers process independent events concurrently.
- [ ] One event cannot have two simultaneous valid claims.
- [ ] Retry backoff and the configurable retry cap work as expected.
- [ ] `ok`, `fail_then_succeed:N`, `always_fail` and `slow:N` are supported.
- [ ] Lease heartbeat handles slow events longer than the lease duration.
- [ ] Killing a worker allows another worker to recover the event.
- [ ] Crash recovery after business-row commit does not create a duplicate row.
- [ ] Attempt history is complete and attempt numbers remain monotonic.
- [ ] Manual retry gives a fresh retry budget without resetting total attempt numbers.
- [ ] Operations page shows event state, attempts, errors and required UI states.
- [ ] Meaningful PostgreSQL integration tests pass.
- [ ] 500-event burst reaches terminal states (stretch).
- [ ] README commands, library choices, test results and known limitations match the committed implementation.

## Assessment focus

The assessment emphasizes correctness under concurrency, duplicate protection, retry behavior, crash recovery, persistence and data modeling, meaningful tests, and the developer's understanding of engineering trade-offs. Be ready to explain each invariant and demonstrate the failure scenarios from a clean Docker Compose startup.
