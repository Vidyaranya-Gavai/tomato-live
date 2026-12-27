# Tomato Live: architecture

How the backend is put together, where each piece of state lives, how it stays correct under concurrency, and the trade-offs behind it.
The README covers setup, the API and each feature's behaviour in detail; this document is the map.

## Contents

1. [System overview](#system-overview)
2. [Where state lives](#where-state-lives)
3. [Modules](#modules)
4. [Order lifecycle](#order-lifecycle)
5. [Dispatch, end to end](#dispatch-end-to-end)
6. [Data model](#data-model)
7. [Correctness under concurrency](#correctness-under-concurrency)
8. [Rider locations and how writes scale](#rider-locations-and-how-writes-scale)
9. [Live tracking](#live-tracking)
10. [AI support](#ai-support)
11. [Failure handling](#failure-handling)
12. [Deployment](#deployment)
13. [Trade-offs](#trade-offs)
14. [Scaling further](#scaling-further)

## System overview

One NestJS application (a modular monolith) with two stores: **PostgreSQL is the source of truth** for everything that must never be
wrong (orders, offers, rider capacity, payments), and **Redis holds what is hot or short-lived** (rider positions, job queues,
pub/sub notes, rate-limit counters). The same code runs as an API server, a queue worker, or both, chosen by `PROCESS_ROLE`.

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]
    R[Restaurant app]
    D[Rider app]
    O[Ops / admin]
    P[Payment provider]
  end

  C & R & D & O -->|"HTTPS, JWT"| CADDY
  P -->|"signed webhook"| CADDY
  CADDY["Caddy: TLS, unbuffered SSE"] --> API

  subgraph APP["NestJS process (PROCESS_ROLE = all | api | worker)"]
    API["HTTP API: auth, validation, rate limits"]
    S["SSE tracking streams"]
    W["Queue workers: dispatch, offer timeout"]
    T["Timers: presence sweep, recovery sweep"]
  end

  API --> PG[("PostgreSQL: orders, offers, riders, events, idempotency keys, payment events")]
  API --> RD[("Redis: GEO and presence, BullMQ queues, pub/sub, rate-limit counters")]
  S -->|subscribe| RD
  S --> PG
  W --> PG
  W --> RD
  T --> PG
  T --> RD
  API -->|"support questions"| AI["Anthropic API (Claude Sonnet 5.6)"]
```

Request handling never waits on slow work. Moving an order to READY commits and returns; a queue worker finds the rider. A rider's ping is
one Redis call; nothing is written to PostgreSQL as riders move.

## Where state lives

| State | Store | Why there |
| --- | --- | --- |
| Users, restaurants, riders (capacity, `active_load`, `reserved`, online status) | PostgreSQL | Capacity is enforced by a `CHECK` constraint and changed inside the same transactions as offers |
| Orders, status, timestamps, the promised ETA | PostgreSQL | The state machine is a compare-and-set on the row |
| Offers (who was offered what, deadline, outcome) | PostgreSQL | A partial unique index allows one live offer per order |
| Order events (the timeline) | PostgreSQL | Append-only audit trail; also the input to delay classification |
| Idempotency keys, payment event ids | PostgreSQL | Claimed in the same transaction as the work they guard |
| Rider positions, last-heard times | Redis (GEO set, sorted set, hash per rider) | Written every few seconds by every rider; only the latest value matters |
| Dispatch and offer-timeout jobs | Redis (BullMQ) | Delayed jobs with retries; a lost job is repaired from PostgreSQL by the recovery sweep |
| "Something changed" notes, rider position fan-out | Redis pub/sub | Fire-and-forget; streams re-read PostgreSQL, so a lost note costs latency, not correctness |
| Rate-limit counters | Redis | Shared by every instance; the limiter fails open if Redis is down |

The rule that follows from this table: **anything Redis holds can be lost without breaking an invariant.** Positions come back with the
next ping, jobs are re-queued by the recovery sweep, and streams re-read the database.

## Modules

| Module | Responsibility |
| --- | --- |
| `auth` | Register, login, JWT, a global auth guard and a roles guard, the admin seed |
| `orders` | Order creation with `Idempotency-Key`, pricing, the transition table, status changes and their side effects |
| `payments` | The webhook: HMAC check on the raw bytes, idempotent by event id, marks the order PAID |
| `location` | Rider pings (one Lua script), nearest-rider search, presence and the offline sweeper |
| `dispatch` | The dispatch and offer-timeout queues and workers, candidate search, the offer transaction, accept and reject, the recovery sweep |
| `riders` | Rider-facing endpoints: location, offers list, accept, reject |
| `tracking` | SSE streams, the Redis pub/sub hub, the ETA estimate |
| `support` | AI support: order facts, delay rules, the model's tools and loop, the grounding check, the ops delay report |
| `rate-limit` | Redis-backed throttler storage and per-route limits |
| `queue`, `redis`, `db`, `config`, `health`, `eval`, `common` | Infrastructure: BullMQ setup, clients, validated config, liveness and readiness, the test hook, errors, validation, Swagger |

Modules depend on each other through services, never through each other's tables. Other modules tell tracking that an order changed by
calling its publisher after they commit.

## Order lifecycle

Every transition rule is one line in one table (`src/orders/order-state-machine.ts`); the service reads it and nothing else decides
what is allowed.

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer, with Idempotency-Key
  PLACED --> ACCEPTED: restaurant or admin, only once PAID
  ACCEPTED --> READY: restaurant or admin, queues dispatch
  READY --> PICKED_UP: the assigned rider or admin
  PICKED_UP --> DELIVERED: rider or admin
  PLACED --> CANCELLED: customer, restaurant or admin
  ACCEPTED --> CANCELLED: restaurant or admin
  READY --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- **Who may act** is worked out per order: a user can be the customer, the restaurant's owner, the assigned rider and/or an admin. A
  user with no relation to the order gets 404, not 403, so order ids cannot be probed.
- **A move is a compare-and-set:** `UPDATE orders SET status = $to ... WHERE id = $id AND status = $from_just_read`. Of two
  simultaneous moves only one updates a row; the other gets `409 INVALID_TRANSITION`.
- **Payment gates acceptance.** The webhook sets `payment_status = PAID`; the restaurant can accept only after that.
- **Cancelling gives capacity back:** a cancelled order cancels its live offer and frees the rider's reserved slot or load, in the same
  transaction.
- Every change appends an `order_events` row and, after commit, publishes a note for the tracking streams.

## Dispatch, end to end

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API
  participant PG as PostgreSQL
  participant Q as BullMQ (Redis)
  participant W as Dispatch worker
  participant G as Redis GEO
  participant Rider

  Rest->>API: POST /api/orders/:id/status {READY}
  API->>PG: compare-and-set ACCEPTED to READY
  API->>Q: add dispatch job (job id = order id)
  API-->>Rest: 200
  Q->>W: run dispatch job
  W->>G: riders near the pickup, rings of 3, 5, 8 km
  W->>PG: BEGIN, lock order, insert offer (deadline clock_timestamp() + 30 s), reserve a rider slot, COMMIT
  W->>Q: offer-timeout job, delayed to the deadline
  Rider->>API: GET /api/riders/:id/offers
  Rider->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: BEGIN, lock order, offer, rider, check deadline with clock_timestamp(), assign, COMMIT
  API-->>Rider: 200 with the order
  Note over Q,W: At the deadline the timeout job finds the offer closed and does nothing
```

- **Candidates** are online riders, heard from within the offline window, with a free slot, never offered this order before, nearest
  first, from the first ring that has anyone.
- **Nobody free:** the job re-queues itself after `DISPATCH_RETRY_SECONDS` and the timeline records `NO_RIDER_AVAILABLE` once.
- **Timeout or reject:** the offer is closed, the slot freed, the order queued again, and that rider is never offered it again.
- **Lost jobs** (Redis restart, a queue write failing after the commit, a dead worker) are found by the recovery sweep every 15 s:
  overdue pending offers are expired, and READY orders with no rider, no live offer and no job are queued again.

## Data model

```mermaid
erDiagram
  users ||--o{ restaurants : owns
  users ||--o| riders : "is (same id)"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : delivers
  orders ||--o{ offers : "is offered as"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : "has history"
  users |o--o{ order_events : "acted in"

  users {
    uuid id PK
    enum role "CUSTOMER, RESTAURANT, RIDER, ADMIN"
    string email UK
    string password_hash "scrypt"
  }
  restaurants {
    uuid id PK
    uuid owner_user_id FK
    float lat
    float lng
    int avg_prep_min
  }
  riders {
    uuid id PK "= users.id"
    int capacity "CHECK >= 1"
    int active_load "orders being carried"
    int reserved "pending offers"
    enum status "ONLINE, OFFLINE"
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "null until assigned"
    enum status "PLACED ... DELIVERED, CANCELLED"
    enum payment_status "PENDING, PAID"
    json items
    decimal total "CHECK >= 0"
    float pickup_lat
    float dropoff_lat
    int eta_seconds "promised at acceptance"
    timestamptz accepted_at "and ready_at, picked_up_at, delivered_at, cancelled_at"
  }
  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    enum status "PENDING, ACCEPTED, EXPIRED, CANCELLED, REJECTED"
    timestamptz expires_at "set by the database clock"
  }
  order_events {
    int id PK
    uuid order_id FK
    string type "STATUS_CHANGED, PAYMENT_RECEIVED, OFFER_*, RIDER_ASSIGNED, NO_RIDER_AVAILABLE"
    enum from_status
    enum to_status
    uuid actor_id FK
  }
  idempotency_keys {
    uuid customer_id PK
    string key PK
    string request_hash
    json response "replayed on retry"
  }
  payment_events {
    string id PK "provider's event id"
    string order_id
    decimal amount
    string outcome "processed, ignored"
  }
```

**Constraints that carry the design** (the hand-written part of the first migration; Prisma's schema language cannot express them):

| Constraint | Guarantees |
| --- | --- |
| `UNIQUE (order_id) WHERE status IN ('PENDING','ACCEPTED')` on `offers` | At most one live offer per order: no double assignment, whatever the application does |
| `UNIQUE (order_id, rider_id)` on `offers` | A rider is offered an order at most once |
| `CHECK (active_load + reserved <= capacity)` and both counters `>= 0` on `riders` | A rider can never hold more orders and pending offers than they can carry |
| `PRIMARY KEY (customer_id, key)` on `idempotency_keys` | One order per key per customer |
| `PRIMARY KEY (id)` on `payment_events` | A provider event is applied once |
| Partial index on `orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL` | The recovery sweep finds unassigned orders without scanning |

Other choices: UUID keys generated by PostgreSQL; a rider's id is their user id (one row each, no mapping); money as `DECIMAL(10,2)` and
computed in whole paise; timestamps as `timestamptz` with milliseconds; order items as JSON because there is no menu.

## Correctness under concurrency

### How double assignment is prevented

Three independent layers, each enough on its own:

1. **A row lock on the order.** Dispatch, accept, reject, the timeout job, cancellation and status changes all start by locking the order
   row (`SELECT ... FOR UPDATE`), and always take locks in the same order (*order, offers, rider*), so they serialise per order and cannot
   deadlock each other.
2. **The partial unique index** above: a second live offer for the same order cannot be inserted, even by code that skipped the lock.
3. **A compare-and-set on the order's rider:** assignment updates `orders` only `WHERE rider_id IS NULL AND status = 'READY'`.

Capacity is protected the same way: the slot is reserved with a conditional `UPDATE riders SET reserved = reserved + 1 WHERE
active_load + reserved < capacity`, backed by the `CHECK` constraint. On accept, the reservation turns into a load
(`reserved - 1, active_load + 1`), so the rider's total never changes.

Tests prove it under real races: 12 dispatchers at once for one order make one offer; 30 orders racing for 5 riders of capacity 2 make
exactly 10 offers; 20 identical accepts make one assignment. With the locks and the index deliberately removed, those tests fail. On the live deployment, the simulator (G2) ran the brief's scale, 100 riders and 300 orders in 2 minutes: all delivered, no order accepted twice, no rider over capacity, and the riders' counters matched their orders and offers in the production database afterwards.

### What happens when a rider accepts after the timeout

The deadline (`expires_at`) is written by the database clock and checked by the database clock (`clock_timestamp()`, not `now()`, which
is the transaction's start time and can be stale after waiting for a lock), inside the order lock, when the accept is handled. So:

- A late accept is refused with `409 OFFER_EXPIRED` **even if the timeout job has not run yet**. It expires the offer on the spot, frees
  the slot and queues the order for the next rider.
- If the timeout job already expired the offer, the rider gets the same `409 OFFER_EXPIRED`.
- An accept and the timeout job arriving together: whichever takes the lock first decides, by the database clock; the other finds the
  offer closed. If the deadline passes while both wait for the lock, the answer is still "too late", and the offer is expired exactly
  once.
- No application server's clock is involved, so clock drift between instances cannot let a late accept through. There is no grace period.

### Idempotency

- **Order creation:** the `Idempotency-Key` is claimed with `INSERT ... ON CONFLICT DO NOTHING` inside the transaction that creates the
  order. A simultaneous duplicate waits on that row and then replays the stored response; the same key with a different body is `422`.
  15 identical requests at once create one order.
- **Payments:** the provider's event id is claimed the same way in the transaction that applies the payment. A replay is `200 duplicate`.
  The signature is HMAC-SHA256 over `timestamp.raw_body`, compared in constant time, with a 5-minute window against replays.
- **Jobs:** a dispatch job's id is the order id (at most one per order), and every job re-reads the order under its lock, so running one
  twice does nothing the second time.

## Rider locations and how writes scale

A ping (`POST /api/riders/:id/location`, about every 5 s per rider) is **one atomic Lua script on Redis** and never touches PostgreSQL:

1. drop the ping if it is older than the stored one (a delayed packet cannot move a rider backwards);
2. `GEOADD riders:geo` (for "who is near this point?"), `ZADD riders:lastseen` (for "who has gone quiet?"), `HSET` the rider's hash
   (last position, heading, speed) with an expiry;
3. publish the position on the rider's channel for the tracking streams, from inside the same script.

PostgreSQL is written only when a rider's presence changes: the first ping marks them ONLINE, and a sweeper marks anyone silent for 60 s
OFFLINE and removes them from the GEO set. The nearest-rider search also skips anyone silent too long, even before the sweeper runs.

**Why this scales.** The write cost is a handful of in-memory Redis commands per ping, in one round trip, with no lock held between
pings. 100 riders pinging every 5 s is 20 scripts a second; 10,000 riders is 2,000 a second, still a small load for one Redis. The
nearest-rider query (`GEOSEARCH` by radius, capped at 100 results per ring) costs the same however many pings arrive. Nothing grows with
history: only the latest position is kept. Pings have their own rate-limit counter (120 a minute per rider), so a runaway client is cut
off and pings never spend the global request budget. Beyond one Redis, the GEO key would be split per city or region; see
[Scaling further](#scaling-further).

## Live tracking

`GET /api/orders/:id/track` is Server-Sent Events. Every message carries the whole state (status, payment, rider position with a stale
flag, ETA and phase), never a delta, so a client that misses one is correct again with the next.

```mermaid
flowchart LR
  Ping["Rider ping (Lua script)"] -->|"publish rider channel"| PS[("Redis pub/sub")]
  Svc["Order, payment, offer services"] -->|"after commit: publish order channel"| PS
  PS --> Hub["One subscriber connection per process"]
  Hub --> St1["Stream for order A"]
  Hub --> St2["Stream for order B"]
  St1 -->|"re-read state"| DB[("PostgreSQL + rider hash in Redis")]
  St1 -->|"SSE"| Cust["Customer"]
```

- An order note says only "something changed"; the stream re-reads the order, so what a customer sees always comes from the database.
- Each process holds one Redis subscriber for all its streams and shares a channel between streams following the same rider. Every
  instance subscribes for itself, so a ping handled on one instance reaches a customer connected to another.
- A heartbeat (every 15 s) re-reads the state, which makes the ETA count down and repairs any missed note (pub/sub keeps nothing).
  Position messages are throttled to one a second per stream; status, rider and payment messages are never held back.
- The ETA is straight-line distance × 1.3 at 5.5 m/s plus fixed allowances for each remaining step (details in the README).

## AI support

`POST /api/support/ask` answers "where is my order?" and "why is it late?". The design keeps the model away from facts it could invent:

```mermaid
flowchart LR
  Q["Question"] --> L["Tool loop: Claude Sonnet 5.6, max 6 turns, 25 s"]
  L -->|"tool calls"| Tools["6 read-only tools, scoped to the caller's orders"]
  Tools --> F["OrderFacts: PostgreSQL + Redis, read once per request"]
  F --> DC["Delay classifier (rules)"]
  L --> G{"Grounding check: did it read the order? does it claim a status the order never reached?"}
  G -->|pass| A["Answer, source: llm"]
  G -->|fail| TPL["Template answer from the same facts, source: fallback"]
  L -->|"error, timeout, refusal, no key"| TPL
```

- **Facts come from one place.** The tools, the template answer and the ops report all read `OrderFacts`, built by the same code that
  feeds live tracking, with the same visibility rule as `GET /api/orders/:id`.
- **Delay reasons are rules, not the model** (each leg of the journey has a usual time; the reason is the leg furthest over), so they are
  repeatable, testable and come with evidence. The model only puts them into words. Ops get them for every active order at
  `GET /api/admin/delays`.
- **The answer is checked before it is sent.** An answer claiming a status the order has not reached, or written without looking the
  order up, is replaced by the template. `status`, `eta_seconds` and `delay` in the response are always copied from the database.
- The customer's text goes inside `<question>` tags as data; the system prompt and tool list are fixed, so they are served from the prompt
  cache.

## Failure handling

| Failure | Effect | What recovers it |
| --- | --- | --- |
| A queue write fails after the order became READY | The request still succeeds; the order has no dispatch job | Recovery sweep queues it within 15 s |
| The offer-timeout job is lost | The offer stays pending past its deadline (an accept is still refused by the deadline check) | Recovery sweep expires it 5 s past the deadline and re-dispatches |
| A worker dies mid-job | BullMQ marks the job stalled and retries it | Jobs are idempotent under the order lock |
| Redis restarts | Positions, queues and counters are lost (production Redis uses AOF, so usually they are not) | Riders' next ping restores positions; the sweep re-queues READY orders; streams re-read on reconnect |
| Redis down | Pings and dispatch cannot run; readiness reports 503 | The rate limiter fails open so the rest of the API keeps answering |
| A pub/sub note is missed | A tracking message arrives late | The stream heartbeat re-reads within 15 s |
| A rider goes silent | They stop being offered orders; the sweeper marks them OFFLINE after 60 s | Tracking marks the position stale; support flags `RIDER_OFFLINE` |
| The payment provider retries or replays a webhook | Same event id | Recorded once; replays answer `200 duplicate` |
| A client retries order creation | Same `Idempotency-Key` | The stored response is replayed |
| The Anthropic API is down, slow or refuses | No model answer | A server-side fallback model for refusals, then the template answer |
| The process gets SIGTERM | | Open streams are closed (clients reconnect), queues and connections shut down cleanly |

## Deployment

```mermaid
flowchart LR
  Internet -->|"80 / 443"| SG["AWS security group: 80 and 443 only, no SSH"]
  SG --> EC2
  subgraph EC2["EC2 t3.small, Ubuntu 24.04, Docker Compose"]
    Caddy["Caddy: Let's Encrypt, HTTP to HTTPS, SSE passthrough"] --> App["app (NestJS, PROCESS_ROLE=all)"]
    App --> PGc[("postgres:17, volume")]
    App --> Rc[("redis:7, noeviction + AOF, volume")]
  end
  Admin["Me"] -->|"Session Manager (IAM), git pull, compose up"| EC2
```

- One instance on AWS free credits with a free DuckDNS name; only Caddy publishes ports. PostgreSQL and Redis are not reachable from
  outside.
- Releases: push to `main`, then `deploy.sh` fast-forwards the server's clone and rebuilds; the app container applies migrations on start.
- Secrets live only in the server's `.env`, generated on the server.

## Trade-offs

| Decision | Why | What it costs | At larger scale |
| --- | --- | --- | --- |
| Modular monolith, one codebase, `PROCESS_ROLE` switch | One deployable, transactions across orders, offers and riders, simple to reason about in five days | Modules share a process and a database | Run `api` and `worker` roles as separate fleets; split services only where team or load demands |
| PostgreSQL for assignment, Redis for positions (not PostGIS) | Assignment needs transactions and constraints; positions need cheap, frequent writes with no history | Two stores to run; a candidate list from Redis is re-checked in PostgreSQL | Same split; positions history, if needed, goes to a time-series store |
| Pessimistic row locks + partial unique index + compare-and-set | Correct by construction, easy to explain; contention is per order, which is low | A dispatcher may wait briefly on a lock | Same; lock scope is already one order |
| Deadlines by the database clock | One clock for every instance; no drift-induced late accepts | Every accept needs the database (it does anyway) | Same |
| BullMQ delayed jobs for timeouts, plus a sweep | Precise 30 s timeouts without polling; the sweep makes lost jobs harmless | Two mechanisms for one rule | The sweep moves to a queue scheduler so one instance runs it |
| One offer at a time, strictly nearest first | Matches the brief, simple, fair, never two riders racing for one order | Slower for an order whose nearby riders keep letting it lapse | Batch offers, scoring by ETA and load, surge-aware choices |
| A rider is never re-offered an order they let lapse | No ping-pong between the same riders | With a tiny fleet an order can wait for a new rider | Allow a re-offer after a cool-down |
| SSE, not WebSockets | One-way data, plain HTTP, browser reconnects by itself | No client-to-server channel on the same connection (not needed) | Same; a fan-out tier if one process holds too many streams |
| Pub/sub "changed" notes + re-read, full state in every message | Clients and streams can never drift from the database | A database read per change per stream | Cache the order state per process, or Redis Streams for replay |
| Straight-line ETA with fixed constants | No map dependency or cost | A few minutes off on winding routes; not learned from data | Routing API and learned prep and handover times |
| Webhook answers `200 ignored` for events it cannot apply | A provider retries any non-2xx forever | A wrong-amount payment needs a human to look at the record | Alerting on `ignored` events, refunds |
| Roles from the JWT, no lookup per request | Location pings stay free of database reads | A role change or deleted account takes effect at token expiry (1 day) | Short-lived tokens with refresh, or a revocation list in Redis |
| Rate limiter fails open | A Redis outage does not take the API down | No limiting during the outage | Same, with alerting |
| Delay reasons by rules, model only for wording, answers checked | Grounded, repeatable, testable; a wrong model answer costs a plainer answer, never a false one | Pattern-based check is English-only; thresholds are guesses | Thresholds learned from delivery data; structured output from the model |
| One EC2 instance with Compose | Cheap, enough for the brief's load, fully under my control | Single point of failure, no automated backups | Managed PostgreSQL and Redis, containers on ECS or Kubernetes behind a load balancer |

## Scaling further

What changes, in order, as load grows:

1. **Separate roles.** Run several `api` instances behind a load balancer and a separate `worker` fleet. Nothing else changes: locks and
   constraints already make concurrent workers safe, and tracking already works across instances through pub/sub.
2. **Managed stores.** PostgreSQL with a replica (tracking and support reads could move to it; dispatch stays on the primary), Redis with
   replication and persistence.
3. **Shard locations by region.** One GEO key per city or zone, chosen from the ping's coordinates; dispatch searches the order's zone.
   Pings for different cities then land on different Redis nodes.
4. **Dispatch at volume.** Partition the dispatch queue by zone; score candidates by ETA and load instead of distance alone; batch two
   orders on one route (a bonus item in the brief).
5. **Tracking at volume.** A dedicated stream tier holding connections, fed by the same pub/sub channels.
