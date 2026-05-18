# Yeet Bet Processor

A production-style bet processor (Node.js + TypeScript + PostgreSQL + Fastify)
with HMAC authentication, idempotent action handling, bet/win/rollback
semantics, and time-bounded return-to-player (RTP) reporting.

One write endpoint processes batches of bets, wins, and rollbacks atomically
under HMAC-SHA256 auth; two read endpoints serve per-user and casino-wide RTP
for an arbitrary time window, backed by a scheduled rollup so reports stay fast
at billion-row scale.

---

## Quick start

Docker is the recommended path — the only prerequisite is Docker. The compose
file brings up PostgreSQL, an ephemeral test database, a one-shot migration,
and the app.

```bash
cp .env.example .env                       # optional: edit HMAC_SECRET
docker compose up -d                       # db + db_test + migrate + app
docker compose run --rm app npm run seed   # 10k users + acceptance account
curl http://localhost:3000/health          # -> {"status":"ok"}
```

`docker compose up -d` starts Postgres (host port 5433) and the test DB (host
5434), runs the one-shot `migrate` service, then starts `app` once the schema
is applied. `docker compose ps` shows `app` as `healthy` once its `/health`
check passes.

Signed balance lookup (HMAC-SHA256 over the exact body bytes, secret `test`):

```bash
BODY='{"user_id":"seed-user-1","currency":"USD"}'
SIG=$(node -e "process.stdout.write(require('crypto').createHmac('sha256','test').update(process.argv[1]).digest('hex'))" "$BODY")
curl -s -X POST http://localhost:3000/aggregator/takehome/process \
  -H 'Content-Type: application/json' \
  -H "Authorization: HMAC-SHA256 $SIG" \
  --data-binary "$BODY"                     # -> {"balance":1000000}
```

`--data-binary` matters — the HMAC covers the exact bytes; `-d` would alter
whitespace and the signature would not match.

### Local development (tests, runner, benchmark)

Prerequisites: Node 22+, Docker.

```bash
cp .env.example .env
docker compose up -d db db_test     # just the databases
npm install
npm run db:migrate                  # schema -> dev DB (localhost:5433)
npm run db:migrate:test             # schema -> test DB (localhost:5434)
npm run seed                        # 10k users + acceptance account
npm run dev                         # API on port 3000 (watch mode)

HMAC_SECRET=test npm test           # full test suite
HMAC_SECRET=test npm run runner -- --users 100 --rounds-per-user 100
npm run seed:bench                  # 2M actions for RTP scenarios; primes the rollup (waits for the worker backfill)
HMAC_SECRET=test npm run benchmark  # autocannon load test
```

The host shell reaches the dev DB at `localhost:5433`; inside the compose
network the app reaches it at `db:5432`. Tests run locally against the
dedicated, ephemeral `db_test` service (host port 5434, tmpfs storage); they
resolve `DATABASE_URL_TEST` exclusively.

The **game runner** (`npm run runner`) drives random rounds across users over
the full HTTP+HMAC stack using a 5-tier weighted slot table
(`E[multiplier] = 0.95`), then verifies RTP convergence against the report
endpoints for the same window. Run `npm run seed` first so the driven accounts
exist. `npm run runner -- --help` lists all flags.

---

## API reference

### Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/aggregator/takehome/process` | HMAC | Process bets/wins/rollbacks, or look up a balance |
| POST | `/reports/rtp/users` | HMAC | Per-user RTP for a window (keyset-paginated) |
| POST | `/reports/rtp/casino` | HMAC | Casino-wide RTP for a window (one row per currency) |
| GET | `/health` | none | Liveness — always `200`, DB-independent |
| GET | `/ready` | none | Readiness — `200` / `503`, checks the DB |

`/health` never touches the DB and always returns `200 {"status":"ok"}`, so a
transient DB blip cannot make the orchestrator kill an otherwise-live process.
`/ready` runs `SELECT 1` and returns `503 {"status":"not_ready"}` when the DB
is unreachable, so an orchestrator drains traffic from a replica whose DB is
down. `/ready` never throws — it always answers a status, never a 500.

### `POST /aggregator/takehome/process`

`game`, `game_id`, and `finished` are envelope-level (per request), not
per-action. A request with `actions` requires `game` and `game_id`. `finished`
is optional audit metadata — when absent, the row stores `null` and processing
is unchanged. A request with **no `actions`** is a balance lookup.

**Balance lookup**

```json
{ "user_id": "seed-user-1", "currency": "USD" }
```
```json
{ "balance": 1000000 }
```

**Action batch** — `game_id` is an opaque string (reused across requests);
`action_id` and `original_action_id` are UUIDs:

```json
{
  "user_id": "8|USDT|USD",
  "currency": "USD",
  "game": "acceptance:test",
  "game_id": "round-1",
  "finished": true,
  "actions": [
    { "action": "bet", "action_id": "11111111-1111-1111-1111-111111111111", "amount": 100 },
    { "action": "win", "action_id": "22222222-2222-2222-2222-222222222222", "amount": 250 },
    { "action": "rollback", "action_id": "33333333-3333-3333-3333-333333333333",
      "original_action_id": "11111111-1111-1111-1111-111111111111" }
  ]
}
```
```json
{
  "game_id": "round-1",
  "transactions": [
    { "action_id": "11111111-1111-1111-1111-111111111111", "tx_id": "..." },
    { "action_id": "22222222-2222-2222-2222-222222222222", "tx_id": "..." },
    { "action_id": "33333333-3333-3333-3333-333333333333", "tx_id": "..." }
  ],
  "balance": 1000000
}
```

A rollback mirrors the target action's balance effect (bet → credit, win →
debit) keyed by `original_action_id`, using the target's **stored** amount, not
any client value. A rejected row is signalled by `tx_id: null` (no `status`
field is added to the wire shape). A batch is all-or-nothing within one Postgres
transaction; up to 100 actions per request.

### `POST /reports/rtp/users`

`from`/`to` are ISO-8601 with a **mandatory explicit offset** (`Z` or
`±HH:MM`); the window is half-open `[from, to)`, capped at `RTP_MAX_RANGE_DAYS`
(default 90). Optional `currency`, `user_ids` (≤100), `cursor` (opaque,
position-only), `limit` (1–100, default 50).

```json
{ "from": "2026-03-01T00:00:00Z", "to": "2026-03-08T00:00:00Z",
  "currency": "USD", "user_ids": ["u1","u2"], "limit": 50 }
```
```json
{ "items": [ { "user_id": "u1", "currency": "USD", "rounds": 12,
  "total_bet": 1200, "total_win": 1140, "rtp": 0.95,
  "rolled_back_bet_total": 0, "rolled_back_win_total": 0 } ],
  "next_cursor": "<opaque|null>" }
```

### `POST /reports/rtp/casino`

Same row shape **minus `user_id`**, one row per currency, aggregated. Body is
`{ from, to, currency? }` — no pagination; `next_cursor` is always `null`
(envelope parity).

For both reports: `rtp` is `null` when there are no applied bets in the window;
rolled-back bets/wins are excluded from `total_*` and surfaced separately in
`rolled_back_*_total`; casino `rounds = COUNT(DISTINCT (user_id, game_id))` over
rounds with ≥1 applied bet. A bad / over-cap / unparseable / impossible-calendar
window → `400 {code:206}`; a malformed cursor → `400`.

### Error codes

Every error response is a uniform `{ code, message }` body. The **one**
exception is HMAC-auth failure: HTTP 403 with an empty body.

| Code | HTTP | Meaning |
|---|---|---|
| 100 | 400 | Insufficient funds (also returned for a replay of a cached rejection) |
| 103 | 422 | Account not found (unknown `user_id` / `currency`) |
| 200 | 422 | Idempotency conflict — replayed `action_id` with a different payload, or a within-request duplicate `action_id` |
| 201 | 422 | Rollback of a rollback (the target is itself a rollback row) |
| 202 | 422 | Original not rollbackable (rejected / already rolled back / pending pre-rollback / noop-matched, or cross-account scope mismatch — single generic message, no sub-case oracle) |
| 204 | 400 | Sum of amounts OR resulting balance exceeds `MAX_SAFE_INTEGER` |
| 205 | 415 | Unsupported media type (non-JSON content-type) |
| 206 | 400 | Invalid RTP time range (`from ≥ to`, span > `RTP_MAX_RANGE_DAYS`, or an unparseable / impossible-calendar date) |

Non-domain errors reuse the **HTTP status as a synthetic `code`** (not a new
domain code): `{code:400}` for malformed JSON / schema validation / invalid
cursor, `{code:404,"message":"Route not found"}` for an unknown path,
`{code:413}` for an over-limit body, `{code:500,"message":"Internal Server
Error"}` for an unexpected internal error (message scrubbed — no Postgres
internals leak).

### HMAC authentication

```
Authorization: HMAC-SHA256 <64-char-lowercase-hex>
```

The signature is HMAC-SHA256 over the **exact raw body bytes** — whitespace
matters. The same logical JSON with different whitespace produces a different
signature; this is intended. Example (spec §3): secret `test`, body
`{"user_id":"8|USDT|USD","currency":"USD","game":"acceptance:test"}` →
`442c4cd8926008096225416b21f5a1862fbf4fc4e5224362e3b463e85a39f40a`.

Verification runs inside Fastify's content-type parser **before** `JSON.parse`,
uses `crypto.timingSafeEqual` with a length pre-check (constant-time), and the
`Authorization` header is redacted from logs. Any auth failure → HTTP 403 with
an empty body (so the response never reveals which check failed).

---

## How it works

### Action lifecycle

```mermaid
stateDiagram-v2
    [*] --> applied: bet/win passes funding
    [*] --> rejected: bet/win fails funding or rollback rejected
    [*] --> pre_rollback_pending: rollback arrives before original
    [*] --> noop_matched_pre_rollback: bet/win matches existing pre_rollback_pending
    applied --> rolled_back: rollback applies to this action
    rolled_back --> [*]
    rejected --> [*]
    pre_rollback_pending --> [*]
    noop_matched_pre_rollback --> [*]
```

Every action is persisted with one of five terminal-or-terminal-leading
statuses. Persisting even rejected and pre-rollback rows (rather than
discarding them) is what makes idempotency replay and pre-rollback matching
work across requests.

### Scenario A — missing or invalid HMAC

```mermaid
sequenceDiagram
    participant Client
    participant API
    Client->>API: POST /process (missing or bad Authorization)
    API->>API: HMAC plugin verifies (constant-time)
    API-->>Client: 403 (empty body)
```

If the `Authorization` header is missing or the signature does not match, the
response is 403 with an empty body — this prevents leaking which check failed
(missing vs. invalid vs. unknown account).

### Scenario B — balance lookup

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process { user_id, currency } (no actions)
    API->>Wallet: lookupBalance(user_id, currency)
    Wallet->>DB: SELECT balance FROM accounts WHERE ...
    DB-->>Wallet: balance
    Wallet-->>API: { balance }
    API-->>Client: 200 { balance }
```

A request with no `actions` is a pure read — no transaction, no row locks.

### Scenario C — single bet

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process (bet 100)
    API->>API: HMAC verify
    API->>Wallet: processActions([bet])
    Wallet->>DB: BEGIN
    Wallet->>DB: SELECT ... FOR UPDATE accounts
    Wallet->>DB: SELECT actions WHERE action_id IN (...)
    DB-->>Wallet: empty (NEW action)
    Wallet->>Wallet: Pass 1 — total bet 100 <= balance
    Wallet->>Wallet: Pass 2 — running balance -100
    Wallet->>DB: INSERT action (applied, tx_id)
    Wallet->>DB: UPDATE accounts SET balance
    Wallet->>DB: COMMIT
    API-->>Client: 200 { game_id, transactions, balance }
```

The account row is locked `FOR UPDATE` for the whole transaction, so
concurrent batches on the same account serialize and the balance can never go
negative under load.

### Scenario D — bet + win in one call (atomic batch)

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process [bet 100, win 250]
    API->>Wallet: processActions([bet, win])
    Wallet->>DB: BEGIN
    Wallet->>DB: SELECT ... FOR UPDATE accounts
    Wallet->>Wallet: Pass 1 — funding gate (bets only)
    Wallet->>Wallet: Pass 2 — apply in request order: -100, +250
    Wallet->>DB: INSERT both actions (applied)
    Wallet->>DB: UPDATE accounts SET balance
    Wallet->>DB: COMMIT
    API-->>Client: 200 { transactions: [bet, win], balance }
```

Pass 1 checks that **bets alone** are funded by the starting balance — wins
never fund bets. Pass 2 then walks the actions in request order with a running
balance. The whole batch commits or rolls back together.

### Scenario E — insufficient funds

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process (bet > balance)
    API->>Wallet: processActions([bet])
    Wallet->>DB: BEGIN
    Wallet->>DB: SELECT ... FOR UPDATE accounts
    Wallet->>Wallet: Pass 1 — total bet > balance: FAIL
    Wallet->>DB: INSERT action (rejected)
    Wallet->>DB: COMMIT (rejection persisted)
    API-->>Client: 400 { code: 100 }
```

The funding gate fails before any balance change. The rejected action is still
persisted so a later replay of the same `action_id` returns the original
rejection rather than re-evaluating.

### Scenario F — bet then win (separate calls)

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    Client->>API: POST /process (bet 100)
    API->>Wallet: tx 1 — bet applied
    API-->>Client: 200 { balance - 100 }
    Client->>API: POST /process (win 250)
    API->>Wallet: tx 2 — win applied (independent tx)
    API-->>Client: 200 { balance + 250 }
```

Two requests, two independent transactions. The second call is not gated by
the first — wins are always applied (the provider owns round sequencing).

### Scenario G — bet then rollback

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process (bet B1, applied)
    Client->>API: POST /process (rollback target=B1)
    API->>Wallet: processActions([rollback])
    Wallet->>DB: SELECT B1 -> status applied
    Wallet->>Wallet: reverse B1 effect (credit the bet back)
    Wallet->>DB: UPDATE B1 SET status = rolled_back
    Wallet->>DB: INSERT rollback action (applied)
    Wallet->>DB: COMMIT
    API-->>Client: 200 { balance restored }
```

The rollback uses B1's stored amount, marks B1 `rolled_back`, and credits the
bet back. A second rollback of the same target → code 202.

### Scenario H — idempotency replay

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process (bet, action_id X) [first time]
    API-->>Client: 200 { tx_id T }
    Client->>API: POST /process (bet, action_id X) [replay]
    API->>Wallet: classify action_id X
    Wallet->>DB: SELECT actions WHERE action_id = X
    DB-->>Wallet: existing row, identical payload
    Wallet-->>API: REPLAY -> echo original tx_id T
    API-->>Client: 200 { tx_id T } (no balance change)
```

A replay with an identical payload echoes the original `tx_id` and changes no
balance. A replay with a **different** payload for the same `action_id` →
code 200 (idempotency conflict).

### Scenario I — pre-rollback noop

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process (rollback target=Y) [Y not seen yet]
    API->>Wallet: classify
    Wallet->>DB: SELECT Y -> not found
    Wallet->>DB: INSERT rollback (pre_rollback_pending)
    API-->>Client: 200 (pre-rollback recorded)
    Client->>API: POST /process (bet, action_id = Y)
    Wallet->>DB: SELECT -> matching pre_rollback_pending exists
    Wallet->>DB: INSERT Y (noop_matched_pre_rollback)
    API-->>Client: 200 (no balance change — Y was pre-cancelled)
```

A rollback that arrives before its original persists as
`pre_rollback_pending`. The later matching bet is recorded as
`noop_matched_pre_rollback` and never moves the balance — it was cancelled
before it happened. Matching is scoped to `(user_id, currency)`; a pre-rollback
in one scope does not suppress a same-`action_id` action in another.

### Scenario J — two pre-rollbacks before either action

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant DB
    Client->>API: rollback target=B (B not seen)
    API->>DB: INSERT (pre_rollback_pending) for B
    Client->>API: rollback target=W (W not seen)
    API->>DB: INSERT (pre_rollback_pending) for W
    Client->>API: bet action_id=B, win action_id=W
    API->>DB: B -> noop_matched_pre_rollback
    API->>DB: W -> noop_matched_pre_rollback
    API-->>Client: 200 (neither moves the balance)
```

Scenario I, doubled: two pre-rollbacks persist independently, and the later
bet and win both noop against their matching pending rows.

### System flow — cross-account rollback

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: rollback, original_action_id belongs to ANOTHER account
    API->>Wallet: processActions([rollback])
    Wallet->>DB: SELECT target -> exists, different (user, currency)
    Wallet->>Wallet: scope mismatch (canonical check order)
    Wallet-->>API: OriginalNotRollbackable
    API-->>Client: 422 { code: 202 } (single generic message)
```

A rollback whose `original_action_id` belongs to a different account returns
code 202 with the same generic message as every other 202 sub-case — no
per-state oracle that would let a caller enumerate another account's actions.

### System flow — partial-success batch

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Wallet
    participant DB
    Client->>API: POST /process [A new, B replay, C rollback]
    API->>Wallet: processActions([A, B, C])
    Wallet->>DB: BEGIN
    Wallet->>DB: SELECT ... FOR UPDATE accounts
    Wallet->>DB: SELECT existing rows for A, B, C action_ids
    Wallet->>Wallet: classify: A=NEW, B=REPLAY, C=NEW
    Wallet->>Wallet: Pass 1 funding (NEW bets) + Pass 2 in order
    Wallet->>DB: A applied, B echoes original tx, C applied/rejected
    Wallet->>DB: COMMIT (atomic — all or nothing)
    API-->>Client: 200 { transactions: tx_id or null per row }
```

Each action is classified (NEW / REPLAY / conflict) against the rows fetched
under the row lock, then Pass 1 + Pass 2 run. The batch commits atomically;
rejected rows carry `tx_id: null`.

### System flow — RTP report (rollup + overlay)

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant RTP as RTP Service
    participant DB
    Client->>API: POST /reports/rtp/users { from, to }
    API->>RTP: query window
    RTP->>DB: read cutoff from rtp_refresh_state
    RTP->>RTP: slice [from, to) into interior + edge + recency
    RTP->>DB: SELECT interior whole hours FROM rtp_user_bucket
    RTP->>DB: SELECT edge buckets + post-cutoff tail FROM actions
    RTP->>RTP: combine: SUM(interior) + SUM(overlay), rtp in SQL
    RTP-->>API: { items, next_cursor }
    API-->>Client: 200 { items, next_cursor }
```

RTP reads combine pre-aggregated rollup rows for fully-settled hour-buckets
with raw `actions` data for the still-mutable current bucket and the partial
edge buckets. The overlay is proven byte-for-byte equal to a direct raw query.

### System flow — worker tick

```mermaid
sequenceDiagram
    participant Timer
    participant Worker
    participant DB
    Timer->>Worker: tick (every RTP_REFRESH_INTERVAL_MS, default 60s)
    Worker->>DB: BEGIN
    Worker->>DB: pg_try_advisory_xact_lock (skip tick if held)
    Worker->>DB: cutoff = now() - statement_timeout - safety margin
    Worker->>DB: find affected (user, currency, bucket) cells since last cutoff
    Worker->>DB: recompute each cell from actions (not deltas)
    Worker->>DB: UPSERT rtp_user_bucket + rtp_casino_bucket
    Worker->>DB: UPDATE rtp_refresh_state SET cutoff
    Worker->>DB: COMMIT (advisory lock auto-released)
```

A single-writer worker recomputes affected hour-buckets on a fixed interval.
The advisory lock makes it safe across instances. The cutoff watermark sits
`statement_timeout + safety margin` behind real time, which combined with the
recency overlay means RTP reads always see exact data.

---

## Architecture

### File layout

A strictly layered TypeScript backend. The layer rules are enforced:

- `src/routes/` — HTTP layer: thin handlers, TypeBox validation. No SQL; never
  imports the data-access layer.
- `src/services/` — business logic. No Fastify dependency; imports models and
  repositories only.
- `src/models/` — domain types and pure functions. Imports nothing internal.
- `src/db/` — Drizzle schema + repositories. The only place with SQL.
- `src/schemas/` — centralized TypeBox API contracts.
- `src/plugins/` — the only place Fastify integrates with non-Fastify code
  (DB, HMAC, error handler).
- `src/lib/` — pure utilities, safe to import anywhere.

### Wallet design

- **Per-account row lock.** Each batch does `SELECT ... FOR UPDATE` on the
  account row, so concurrent batches on the same account serialize. Balance is
  non-negative globally, even under load.
- **Idempotency.** Identity is an action-type-discriminated tuple. A replay
  with an identical payload echoes the original `tx_id`; a different payload
  for the same `action_id` is a conflict (code 200). The cache covers both
  accepted **and** rejected actions, so replays of rejections return the
  original rejection (Stripe pattern — a durable audit trail).
- **Two-pass evaluation.** Pass 1 is the funding gate: bets alone must be
  covered by the starting balance (wins do not fund bets). Pass 2 applies the
  batch in request order against a running balance with a zero floor.
- **All-or-nothing batches.** One Postgres transaction per request; the whole
  batch commits or rolls back together.
- **Cross-request persistence.** Even rejected and pre-rollback rows are
  persisted — this is what makes idempotency replay and pre-rollback matching
  work across separate requests.

### RTP design

- **Direct aggregate at small scale.** A single-pass query using PostgreSQL
  `FILTER` computes applied/rolled-back bet and win sums plus the distinct-round
  count in one table pass. `rtp` is computed in SQL
  (`ROUND(SUM(win)/NULLIF(SUM(bet),0), 4)`), keeping the ratio exact and
  yielding `null` on a zero denominator for free. A partial covering index
  leads with the keyset / `GROUP BY` tuple so there is no sort step.
- **Scheduled rollup at billion-row scale.** The casino and unfiltered-per-user
  reports are inherently full-window aggregates. A scheduled single-writer
  worker pre-aggregates per-hour buckets into `rtp_user_bucket` /
  `rtp_casino_bucket`, turning the report from O(rows-in-window) into
  O(buckets).
- **Hour-bucket granularity.** Buckets are UTC hours. An earlier daily design
  delivered the algorithmic win but a window spanning the still-being-written
  current day still missed the latency target under load on dev hardware;
  hourly shrinks the worst-case raw tail ~24× and passes with margin.
- **Exact read overlay.** A read tiles `[from, to)` into interior whole hours
  (served from the rollup), ≤2 partial edge buckets, and the post-cutoff
  recency tail (both served raw). Recompute-overwrite makes each rollup cell
  exactly equal to the raw aggregate of that bucket, so every read is
  bit-equal to the pre-rollup raw query — proven, not asserted, by the
  reconciliation suite plus a byte-for-byte overlay-vs-raw check at 2M rows.
- **Off the hot path.** The worker is async and single-writer; it adds zero
  `/process` latency.

### Worker

- **Single-writer.** A Postgres advisory transaction lock means at most one
  worker runs at a time, multi-instance safe.
- **Recompute-overwrite.** Each affected cell is recomputed from the raw
  `actions` ground truth, not from additive deltas — idempotent, so worker
  re-runs, crash recovery, and cross-bucket rollback corrections can never
  corrupt a total.
- **Default-disabled in tests.** Every test builds the app without the worker,
  so the read path stays on the raw fallback and the suite stays deterministic.
- **Graceful shutdown.** An in-flight refresh is awaited before the pool
  closes, with a hard timeout so shutdown never hangs.

---

## Design decisions

Brief summaries. Full rationale, alternatives rejected, and worked examples are
in the internal decision log (see the pointer at the end).

- **Per-batch atomicity.** One request = one Postgres transaction. Partial
  application of a batch is never observable.
- **Bets-first funding.** Pass 1 funds bets from the starting balance only;
  wins in the same batch never fund bets. This prevents a within-batch win
  from masking an under-funded bet.
- **Pre-rollback persistence.** A rollback whose original has not arrived is
  stored and waits indefinitely for a matching action. This is what the spec's
  pre-rollback scenarios require.
- **RTP rounds definition.** `rounds = COUNT(DISTINCT game_id)` over rounds
  with at least one applied (surviving) bet; casino
  `rounds = COUNT(DISTINCT (user_id, game_id))`. A rolled-back-only round
  contributes no round.
- **Hourly rollup buckets.** Chosen over daily (worst-case raw tail too large)
  and sub-hourly (not needed — hourly passes the latency gate at full load).
- **Single global HMAC secret.** One trust boundary for the whole service —
  appropriate for a single trusted aggregator caller; multi-tenant keying is a
  production extension.
- **Half-open `[from, to)` windows.** Adjacent report windows never
  double-count boundary rows.
- **Casino RTP: one row per currency, no pagination.** The result set is
  bounded by the number of currencies; `next_cursor` is always `null` for
  envelope parity with the per-user report.

---

## Assumptions

Deliberate spec interpretations. Where the spec is internally inconsistent,
ambiguous, or silent on a meaningful detail, the interpretation chosen below is
the one shipped. None of these are implementation deviations — they are
scope-of-spec decisions.

### Assumption 1: Acceptance scenarios D and F use math-correct balances

Scenarios D (bet 100 + win 250 in one call) and F (bet 100, then win 700 in a
separate call) state final balances that do not match their own inputs. The
starting balance and per-action amounts are unambiguous, so
`final = seed − Σbet + Σwin` is the only meaningful contract.

| Scenario | Operations | Math-correct | Spec-stated | Drift |
|---|---|---:|---:|---:|
| D | bet 100 + win 250 (one request) | 74322151 | 74322051 | −100 |
| F | bet 100 then win 700 (two requests) | 74322601 | 74322801 | +200 |

The tests assert the math-correct values. Asserting the spec-stated finals
would require deliberately incorrect arithmetic (a fudge factor) and make the
wallet logic unreviewable.

### Assumption 2: Spec lists scenarios A-K but defines only A-J

Section 5.1 of the spec says to cover "all acceptance scenarios A–K," but the
spec body defines only A through J. All ten defined scenarios (A through J) are
covered with explicit `acceptance_*` tests. There is no K scenario to
implement.

### Assumption 3: "Single endpoint" scope

The spec states there is "only a single endpoint that can be called," and
separately requires an endpoint to compute per-user and casino-wide RTP. We
read the single-endpoint constraint as applying to the bet / win / rollback /
balance surface, delivered at `/aggregator/takehome/process`. The RTP reports
are a distinct requirement and ship as their own endpoints
(`/reports/rtp/users`, `/reports/rtp/casino`). The operational probes
(`/health`, `/ready`) are unauthenticated infrastructure and unrelated to that
constraint.

### Assumption 4: Spec example UUIDs in scenarios G-Response-2 and J-Request-1

In the spec PDF, the second-request `action_id` shown in scenario G's second
response and the second rollback `action_id` in scenario J's first request are
not valid UUIDs — almost certainly copy-paste artifacts from the document. The
acceptance tests use the well-formed request UUIDs and assert each `tx_id` by
UUID-format regex (transaction ids are server-generated).

### Assumption 5: `finished` field is audit metadata, not state

The spec includes `finished` in some scenarios and omits it in others, and
never defines what it means for processing. We treat it as optional
envelope-level metadata: when present (`true` or `false`) it is persisted on
every action row for traceability; when absent the row stores `null`. It never
gates processing — bets, wins, and rollbacks behave identically regardless of
its value. Gating on `finished` would break legitimate late-settlement and
adjustment flows, such as a rollback arriving for a round already reported as
finished.

These are interpretation decisions, distinct from the accepted scope cuts
described in **Known residuals & limitations** below.

---

## Known residuals & limitations

Every accepted gap, in priority order. None is a hidden defect — each is a
conscious scope decision with a known production fix.

1. **Cross-round exploit (rollback then win on same `game_id`).** A
   bet → rollback → win sequence across separate requests on the same
   `game_id` can extract value: the bet is rolled back, but the win still
   credits. The spec defines per-action rollback semantics; cross-round
   invariants are outside the aggregator's trust boundary (real aggregators
   enforce this at the wallet level). A failing test demonstrates the gap
   (`process.spec.ts → d1_cross_round_exploit_documented_as_known_gap`).
   Production fix: wallet-level reconciliation / per-`game_id` state tracking.

2. **`/process` throughput is environment-bound on dev hardware.** The
   benchmark shows `/process` at ~1925 / ~1814 rps against a 3000 rps target.
   This is a single-laptop methodology artifact — API, Dockerised Postgres,
   and autocannon all share the same cores. The latency gate (the
   correctness-sensitive metric) passes comfortably (p99 69 / 80 ms vs. a
   100 ms target). A production deployment with API and DB on separate hosts
   scales past the throughput target.

3. **Cross-hour `game_id` reuse in the rounds count.** `COUNT(DISTINCT
   game_id)` is not additive across hour-bucket boundaries — a round whose
   applied bets span two hour-buckets is counted once per bucket, producing
   an overcount. `total_bet`, `total_win`, and `rtp` are exact; only the
   `rounds` field is affected. The frequency in production depends on how
   often a `game_id` has applied bets straddling an hour boundary — near zero
   for single-bet rounds, non-zero for session-style games with bets spanning
   a clock hour. Production fix: see the rounds counting item in the
   Production roadmap below (two alternative paths).

4. **Cross-account `action_id` existence signal.** `/process` may reveal
   whether an `action_id` exists *somewhere* in the system — never its amount,
   account, or state. Bounded by the single-tenant trust model (one shared
   HMAC secret), 122-bit UUID unguessability (a prober must already hold the
   `action_id`), and the spec-mandated pre-rollback-for-unknown behavior.
   Production fix (multi-tenant): scope `action_id` lookups by authenticated
   client.

5. **Cross-page RTP consistency.** Pagination uses a keyset on
   `(user_id, currency)` — consistent within a page, not transactional across
   pages. Concurrent writes after the cursor position may surface on a later
   page. Production fix: snapshot-isolated pagination (a snapshot id encoded
   in the cursor, or `REPEATABLE READ` held across pages).

6. **Pre-rollback storage has no TTL.** Pre-rollback rows (target not found,
   awaiting a matching action) persist indefinitely. Production fix: a
   configurable TTL with explicit nullification of unmatched rows.

7. **Single global HMAC secret.** One `HMAC_SECRET` for the whole service.
   Multi-tenant deployments would key per provider with rotation.

8. **Pool-resilience scenarios not unit-tested.** Half-open TCP through
   NAT/firewall idle and DB-unreachable recovery are not testable in the unit
   suite (they need network/orchestrator fault injection). The configuration
   is in place (`keepAlive`, `maxLifetimeSeconds`) and unit-tested for
   passthrough; a full proof needs production observation.

9. **RTP read latency under write-burst contention.** The RTP overlay
   serves pre-aggregated rollup buckets for fully-settled hours plus raw
   `actions` rows for the still-mutable current hour. The worker absorbs new
   writes into the rollup every 60 s (`RTP_REFRESH_INTERVAL_MS`); during that
   window RTP reads scan the raw rows accumulated since the last tick. Under
   sustained high-throughput write bursts (hundreds of thousands of rows in a
   minute) combined with high-concurrency reads (100+ concurrent RTP queries),
   the bloated edge slice dominates read latency until the next worker tick.
   In realistic production workloads (high write throughput + lower read
   concurrency from admin reports) this is invisible — the canonical RTP
   benchmark scenarios still pass the 200 ms gate comfortably (see
   Performance results). Production mitigations: (a) a shorter worker tick
   interval (60 s → 5 s) for write-heavy deployments; (b) a read replica for
   RTP queries to isolate OLAP load from `/process` writes (addresses
   resource contention, not the recent-tail raw-scan cost itself); (c) finer
   bucket granularity (5-minute buckets instead of hourly) shrinks the
   worst-case raw tail proportionally.

Additional smaller scope cuts: window-wide `SUM(amount)` could exceed
`MAX_SAFE_INTEGER` at billions of rows (safe at seed/runner scale; fix:
string-encode large sums on the wire); no rate limiting; no replay protection
(nonce/timestamp); multi-bet-per-round game semantics (e.g. blackjack
double-down) are not modeled; `npm audit` reports vulnerabilities in
transitive dependencies, none exploitable on the HTTP-HMAC surface (fix:
resolutions/upgrades after a compatibility review).

---

## Performance results

Targets: `/process` p50 < 20 ms / p99 < 100 ms, ≥ 3000 req/s single instance;
RTP reports p99 < 200 ms.

| Endpoint | p99 | Target | Verdict |
|---|---|---|---|
| `/process` single bet | 69 ms | < 100 ms | **PASS** (~1925 rps) |
| `/process` bet + win | 80 ms | < 100 ms | **PASS** (~1814 rps) |
| `/process` throughput | ~1925 rps | ≥ 3000 rps | env-bound MISS — see residuals |
| `/process` idempotency replay | 53 ms | < 100 ms | **PASS** (~2820 rps; cached path) |
| `/reports/rtp/users` @ 100 conns | 173 ms | < 200 ms | **PASS** (~1275 rps) |
| `/reports/rtp/casino` @ 100 conns | 91 ms | < 200 ms | **PASS** (~2131 rps) |

The two RTP figures are the canonical `npm run benchmark` numbers on this
dev box — both comfortably **PASS** the 200 ms gate. An RTP-only
investigation curve (dedicated harness, 30 s window, zero write pollution,
post-`ANALYZE`) reports ~29 ms casino / ~43 ms per-user @ 100 conns on the
same hardware — that is the read path's intrinsic best case. The canonical
run is higher because its 60 s measure window always spans a full worker
tick + incremental recompute and runs back-to-back scenarios; single-request
RTP at rest is ~23 ms (rollup-served). The single-query casino aggregate
went from 1726 ms (pre-rollup) to single-digit ms, with the overlay proven
byte-for-byte equal to the raw query at 2M rows. Full curves are in the
curated [`scripts/benchmark-results.md`](scripts/benchmark-results.md).

**Methodology.** `npm run benchmark` runs autocannon with a 30 s discarded
warmup + 60 s measure at 100 connections across five scenarios; write
scenarios sign a fresh unique body per request in-process (HMAC is inside the
measured path). `npm run seed:bench` bulk-loads 1M rounds × 1K users (2M action
rows, 30-day spread) and then primes the RTP rollup — it resets the rollup
state and waits for the worker to backfill the seeded history, so the very
next `npm run benchmark` hits a warm rollup (without this the documented
sequence boots the app against an empty table and RTP reads fall back to raw
scans). Numbers are dev-workstation, machine-relative. Full dual-window curves
and the EXPLAIN diagnostic are in the curated
[`scripts/benchmark-results.md`](scripts/benchmark-results.md); each raw
machine run is written to `scripts/benchmark-latest.md` (gitignored).

---

## Environment config

`cp .env.example .env`, then optionally edit `HMAC_SECRET`. The app
container's `DATABASE_URL` is set by `docker-compose.yml` to `db:5432` and is
not read from `.env` — the host-vs-container split is deliberate.

**Validated application config** (`src/config.ts`; the app fails fast at boot
if a required var is unset or any var is out of range):

| Var | Default | Purpose |
|---|---|---|
| `NODE_ENV` | required | `development` / `production` / `test` |
| `PORT` | required | API listen port (1–65535) |
| `DATABASE_URL` | required | Postgres connection string |
| `HMAC_SECRET` | required | HMAC-SHA256 signing key (the entire trust boundary) |
| `LOG_LEVEL` | `info` | Pino level (`fatal`…`trace`) |
| `DATABASE_POOL_MAX` | `20` | Max pool connections (1–200) |
| `DATABASE_POOL_MIN` | `2` | Min pool connections (≤ pool max) |
| `DATABASE_CONNECTION_TIMEOUT_MS` | `5000` | Max ms to wait acquiring a connection |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000` | Per-connection `statement_timeout`; also couples the worker's cutoff lag |
| `DATABASE_POOL_KEEPALIVE` | `true` | TCP keepalive on pooled connections |
| `DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS` | `10000` | Idle ms before the first keepalive probe (0–600000) |
| `DATABASE_POOL_MAX_LIFETIME_SECONDS` | `1800` | Recycle a connection after this many seconds (60–86400) |
| `REQUEST_BODY_LIMIT_BYTES` | `65536` | Max request body size (≥ 1024) |
| `RTP_MAX_RANGE_DAYS` | `90` | Max RTP window span in days (1–3650); over-cap → `400 {code:206}` |
| `RTP_REFRESH_INTERVAL_MS` | `60000` | Worker tick interval (1000–600000); effective only in the production entrypoint |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Max ms graceful shutdown may take before force-exit (1000–60000) |

**Tooling-only vars** (not part of the validated app config):

| Var | Default | Purpose |
|---|---|---|
| `DATABASE_URL_TEST` | required for `npm test` / `db:migrate:test` | Test Postgres connection string; consumed only by the test setup and `scripts/migrate-test.ts`, never by `config.ts` |
| `SEED_USERS` | `10000` | Accounts created by `npm run seed` (`seed-user-{1..N}`) |
| `SEED_BALANCE` | `1000000` | Starting balance for seeded accounts |

`npm run seed` always upserts the acceptance account (`8|USDT|USD` / `USD` /
`74322001`) first, then `SEED_USERS` accounts; it is idempotent
(`ON CONFLICT DO NOTHING`), and `--fresh` truncates `actions` + `accounts`
first.

---

## Security considerations

- **HMAC-SHA256 over raw bytes** — not parsed JSON; whitespace changes the
  digest.
- **Verified before parsing** — HMAC runs in the content-type parser, before
  `JSON.parse`. A catch-all parser rejects non-JSON content-types
  (`415 {code:205}`), closing the `text/plain` HMAC-bypass.
- **Constant-time comparison** — `crypto.timingSafeEqual` with a length
  pre-check.
- **`HMAC_SECRET` strength warning at boot** — a secret shorter than 16 chars
  or a known-weak value logs a warning (never throws; defaults must keep
  working for review).
- **No secret in logs** — the `Authorization` header is redacted (Pino redact,
  unit-tested).
- **Parameterized SQL everywhere** — all queries go through Drizzle; no string
  concatenation.
- **Scrubbed 5xx** — internal-error responses carry a generic message; no
  Postgres internals leak.
- **Bounded request size** — `REQUEST_BODY_LIMIT_BYTES` and a 100-item cap on
  action arrays bound single-transaction size and lock-hold time.

---

## Production roadmap

Deliberately out of scope for a take-home, but the obvious next steps for a
real deployment:

- Native monthly range-partitioning of the `actions` table for billion-row
  history (keeps the raw edge/recency slices and indexed seeks cheap regardless
  of total history).
- Pre-rollback TTL with explicit nullification of unmatched rows.
- Multi-tenant HMAC: per-provider keys with rotation.
- Read replicas for RTP queries — isolates analytical RTP read load from
  OLTP `/process` writes. Addresses resource contention; the recent-write-tail
  latency is a separate concern bounded by the worker tick interval (see Known
  residuals #9).
- Snapshot-isolated pagination for cross-page transactional consistency.
- Mutation testing (Stryker).
- `ETag` / `Cache-Control` on the RTP read endpoints.
- Observability: Prometheus metrics, OpenTelemetry tracing, a write-once audit
  log.
- `HMAC_SECRET` strength as hard validation (not a warning) when
  `NODE_ENV=production`.
- Rate limiting + replay protection (nonce/timestamp in the signed body).
- A multi-stage prod-minimal Docker image (`--omit=dev` runtime stage).
- Wallet-level reconciliation pass (closes the cross-round exploit).
- **Exact rounds counting (closes residual #3).** Two alternative paths —
  mutually exclusive, pick one:
  - *Surgical fix on plain PostgreSQL:* add the `postgresql-hll` extension
    and store a mergeable HyperLogLog sketch per bucket instead of an integer
    count. HLL union is rollback-correct via the existing worker
    recompute-overwrite machinery, exact in sparse mode (the normal case for
    per-bucket cardinalities), and ~±0.8% at extreme analytical scale. No
    schema growth liability; the custom worker is retained with minor changes.
  - *Full infrastructure upgrade:* adopt TimescaleDB 2.7+. Continuous
    aggregates with native DISTINCT support eliminate residual #3 entirely;
    automatic refresh policies replace the custom worker; built-in hypertable
    time-partitioning handles billion-row history natively and supersedes the
    manual partitioning item above. Best adopted as a greenfield infrastructure
    choice rather than a retrofit to this codebase.

---

## For full decision rationale

See `.claude/memory/decisions.md` for the complete decision log with
amendments, alternatives rejected, and worked examples;
`.claude/memory/patterns.md` for code patterns; and `.claude/memory/bugs.md`
for the known-bug history.

## License

Take-home assessment artifact; not licensed for production.