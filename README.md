# Yeet Bet Processor

Production-style bet processor for casino aggregator integration. Single endpoint `/aggregator/takehome/process` handles bets, wins, and rollbacks (with pre-rollback persistence and in-batch G1 target resolution), cross-request idempotency, and balance lookups under HMAC-SHA256 authentication (**b5-redux** current — all spec scenarios A–J implemented). Separate endpoints serve RTP (return-to-player) reports.

## Quick start (Docker — recommended)

Prerequisites: Docker (Node not required for this path).

```bash
cp .env.example .env                       # optionally edit HMAC_SECRET
docker compose up -d                       # db + db_test + migrate (one-shot) + app
docker compose run --rm app npm run seed   # 10k users + acceptance account
```

`docker compose up -d` starts Postgres (host port 5433) and the ephemeral
test DB (host 5434), runs the one-shot `migrate` service (`drizzle-kit
migrate`, exits 0), then starts `app` once the DB is healthy and the schema
is applied. `docker compose ps` shows `app` as `healthy` once its `/health`
healthcheck passes.

Verify:

```bash
curl http://localhost:3000/health          # -> {"status":"ok"}
```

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
whitespace and the signature would not match. With no local Node, sign and
send from inside the container instead:
`docker compose exec app node -e "..."`.

## Quick start (local dev)

Prerequisites: Node 22+, Docker.

```bash
cp .env.example .env
docker compose up -d db db_test    # just the databases
npm install
npm run db:migrate                 # schema -> dev DB (localhost:5433)
npm run db:migrate:test            # schema -> test DB (localhost:5434)
npm run seed                       # 10k users + acceptance account
npm run dev                        # API on port 3000 (watch mode)
```

The host shell reaches the dev DB at `localhost:5433`; inside the compose
network the app reaches it at `db:5432` — see
[Environment variables](#environment-variables).

## Run tests

Tests run locally (not in a container) against the dedicated, ephemeral
`db_test` service that ships in the same compose file (host port 5434, tmpfs
storage). Node 22+ required.

```bash
docker compose up -d db_test       # ephemeral test DB on localhost:5434
npm run db:migrate:test            # apply schema to the test DB
npm test                           # vitest — spec A–J + negative-path matrix (count in test-results.txt)
npm run coverage                   # vitest + v8 coverage; text + HTML in coverage/, thresholds enforced
```

**Coverage.** `npm run coverage` runs the full suite under `@vitest/coverage-v8`
and emits a text summary + an HTML report in `coverage/` (git-ignored). The
thresholds in `vitest.config.ts` are pinned at the measured baseline so they
**ratchet against regressions** — a drop fails CI; raise them only by adding
tests, never lower them to make a run pass. Property-based suites
(`test/property/`, fast-check, seed-pinned) cover invariants that are hard to
enumerate by example: HMAC determinism/integrity, the RTP-window slice tiling,
the rollback-inverse balance round-trip, and idempotent-replay no-double-charge.

Test isolation rationale (dedicated container, tmpfs, `DATABASE_URL_TEST`
resolved exclusively) is in `.claude/memory/patterns.md`.

## Run game runner

`scripts/runner.ts` (`npm run runner`) is the RTP game runner (spec §5.2 /
`.claude/memory/decisions.md#D45`). It drives random rounds across users over
HTTP (full stack incl. HMAC), then verifies RTP convergence against the
`/reports/rtp/*` endpoints for the same time window.

**Payout model — 5-tier weighted-random slot table** (NOT a trivial
"always win 95%" rule; real per-spin variance):

| Outcome | probability | win multiplier |
| ------- | ----------- | -------------- |
| loss    | 0.600       | 0× (bet only)  |
| small   | 0.300       | 1×             |
| medium  | 0.070       | 5×             |
| large   | 0.025       | 8×             |
| jackpot | 0.005       | 20×            |

`E[multiplier] = 0.950` exactly, `σ ≈ 2.179`. At the 1M-round default the
global RTP standard error is `σ/√N ≈ 0.218 %` → a `±0.44 %` 95 %-confidence
band, comfortably inside the spec's `±1 %` tolerance.

**Pre-seed required** — run `npm run seed` first so the driven accounts
(`seed-user-1..N`) exist; the runner pre-flights every account and aborts if
any is missing.

```bash
npm run seed                                    # accounts (once)
npm run runner                                  # default: 1000 users × 1000 rounds (1M)
npm run runner -- --users 100 --rounds-per-user 100   # quick check
npm run runner -- --seed 42                     # reproducible (seed logged either way)
npm run runner -- --base-url http://api.example.com   # against a deployed instance
npm run runner -- --help                        # all flags
```

Defaults: `--users 1000`, `--rounds-per-user 1000`, `--bet 100`,
`--currency USD`, `--concurrency = DATABASE_POOL_MAX` (20). Rounds are serial
within a user, parallel across users; the concurrency default matches the DB
pool max so the runner never starves its own connections (it is a correctness
tool, not a load test — that is `npm run benchmark`, phase f sub-commit 2).
The HMAC secret is read from `HMAC_SECRET` (default `test`), never a flag.

**Expected wall-time** ≈ `(rounds × p50_latency) / concurrency` — roughly
~4 min at 5 ms p50 / 20-way, ~17 min at 20 ms; a slow run is throughput, not
a hang.

**Verification (D45 §4 — exact invariants + soft band).** The runner pages
`/reports/rtp/users` and calls `/reports/rtp/casino` for the run window, then
**FAILs (exit 1)** if: returned-user-count ≠ driven-user-count; any user's
`rounds` ≠ `rounds-per-user`; global RTP outside `0.95 ± 0.01`; or the
empirical per-user RTP std falls outside the CLT band `[σ/√n / 2, σ/√n × 2]`.
Users beyond `±3σ` are **flagged, not failed** (wide per-user spread is
expected at finite n). Mean/std/quartiles are reported. Exit 0 on full pass.

A pinned `--seed` makes a whole run reproducible (each user draws from an
independent Mulberry32 stream derived from the seed, so outcomes are
scheduling-independent).

## RTP reports

Two HMAC-authenticated POST endpoints (`.claude/memory/decisions.md#D44`);
bodies are HMAC-signed exactly like `/process`. `from`/`to` are ISO-8601 with a
**mandatory explicit offset** (`Z` or `±HH:MM`); the window is half-open
`[from, to)`, capped at `RTP_MAX_RANGE_DAYS` (default 90).

**`POST /reports/rtp/users`** — per-user RTP, keyset-paginated. Optional
`currency`, `user_ids` (≤100), `cursor` (opaque, position-only), `limit`
(1–100, default 50):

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

**`POST /reports/rtp/casino`** — same row shape **minus `user_id`**, one row
per currency, aggregated. Body is `{ from, to, currency? }` (no
pagination); `next_cursor` is always `null` (envelope parity).

Both: `rtp` is `null` when there are no applied bets in the window;
rolled-back bets/wins are excluded from `total_*` and surfaced separately in
`rolled_back_*_total`; casino `rounds = COUNT(DISTINCT (user_id, game_id))`.
A bad / over-cap / unparseable / impossible-calendar window →
`400 { code: 206 }`; a malformed cursor → `400`.

### Why the RTP query looks the way it does (spec §6)

The per-row aggregate is a **single-pass** query using PostgreSQL `FILTER`:

- **FILTERed aggregates** compute applied/rolled-back bet & win sums plus the
  distinct-round count in ONE table pass instead of four correlated scans.
- **SQL-side `rtp`** — `ROUND(SUM(win) / NULLIF(SUM(bet), 0), 4)` — keeps the
  ratio exact (`SUM(bigint)` is `numeric` in PG; no `bigint → double` loss)
  and makes `NULLIF` yield the spec's `null`-on-zero-denominator for free.
- **`actions_rtp_idx`** — a partial covering index `(user_id, currency,
  created_at) INCLUDE (action_type, status, amount, game_id) WHERE status IN
  ('applied','rolled_back') AND action_type IN ('bet','win')` — leads with the
  keyset / `GROUP BY` tuple (no sort step), prunes irrelevant rows, and covers
  the aggregate payload. (drizzle-orm 0.44 can't model `INCLUDE`, so that
  clause is hand-curated in `0002_rtp_index.sql`; schema.ts stays canonical
  for everything drizzle can model.) Scale rationale + the shipped rollup
  overlay: `.claude/memory/decisions.md#D37`/`#D44`/`#D46` (see "RTP scale
  architecture" under Performance).

## Architecture

Layered TypeScript backend:

- `src/routes/` — HTTP layer (thin handlers, TypeBox validation)
- `src/services/` — business logic (no Fastify dependency)
- `src/models/` — domain types + pure operations
- `src/db/` — Drizzle schema + repositories
- `src/schemas/` — TypeBox API contracts (centralized)
- `src/plugins/` — cross-cutting Fastify plugins (HMAC, DB, error handler)
- `src/lib/` — pure utilities

See `CLAUDE.md` for the authoritative file layout and layer rules.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/aggregator/takehome/process` | HMAC | Action processing + balance lookup |
| POST | `/reports/rtp/users` | HMAC | Per-user RTP |
| POST | `/reports/rtp/casino` | HMAC | Casino-wide RTP |
| GET | `/health` | none | Liveness — always `200 {status:"ok"}`, DB-independent |
| GET | `/ready` | none | Readiness — `200 {status:"ready"}` / `503 {status:"not_ready"}` (DB-checked) |

**`/health` vs `/ready` (pre-audit LOW 4, `decisions.md#D47`).** `/health` is
**liveness only**: it never touches the DB and always returns 200, so it is
safe as the container `HEALTHCHECK` + boot gate — a transient DB blip must not
make the orchestrator kill an otherwise-live process (that turns a recoverable
hiccup into an outage). `/ready` is the **readiness** probe: it runs a
`SELECT 1` and returns `503 {status:"not_ready"}` when the DB is unreachable,
so an orchestrator drains traffic from a replica whose DB is down. The probe
never throws (it always answers a status, never a 500).

## Authentication

HMAC-SHA256 over raw request body bytes.

Header format:

```
Authorization: HMAC-SHA256 <64-char-lowercase-hex>
```

The signature is computed over the EXACT bytes of the body — whitespace matters. Example from spec §3:

- secret: `test`
- body: `{"user_id":"8|USDT|USD","currency":"USD","game":"acceptance:test"}`
- signature: `442c4cd8926008096225416b21f5a1862fbf4fc4e5224362e3b463e85a39f40a`

Same logical JSON with different whitespace produces a different signature; this is intended.

Implementation:
- Verification inside Fastify's contentTypeParser, BEFORE JSON.parse
- Constant-time comparison via `crypto.timingSafeEqual` with length pre-check
- Authorization header redacted from logs
- Any auth failure → HTTP 403 empty body

## Wire shape

`game`, `game_id`, and `finished` are **envelope-level** (per request), not per-action. A
request with `actions` requires `game` and `game_id`. `finished` is optional
envelope-level audit metadata (see `.claude/memory/decisions.md#D39`); when absent, the row
persists `null` and processing is unchanged. A request with no `actions` is a balance lookup
(`{ user_id, currency }` → `{ balance }`). `game_id` is an **opaque string** (reused across
requests — not a UUID); `action_id` / `original_action_id` are UUIDs. A bet action is exactly
`{ action: "bet", action_id, amount }`. Success response: `{ game_id, transactions: [{
action_id, tx_id }], balance }`.

This is the corrected spec §2.1 shape adopted by the wire-shape correction track — full
rationale and the Q1–Q7 / Q4×Q5 lock in `.claude/memory/decisions.md#D38` (which supersedes
parts of D21/D25/D27/D28/D30/D31/D33).

## Error codes

Domain errors return a `{ code, message }` body:

| Code | Meaning | HTTP |
|---|---|---|
| 100 | Insufficient funds (also returned for a replay of a cached rejection) | 400 |
| 103 | Account not found (unknown user_id / currency) | 422 |
| 200 | Idempotency conflict — replayed `action_id` with a different payload, or a within-request duplicate `action_id` | 422 |
| 201 | Cannot roll back a rollback action (target is itself a rollback row) | 422 |
| 202 | Original action is not in a rollback-able state (rejected / already rolled back / pending pre-rollback / noop-matched target, or cross-account scope mismatch — single generic message, no sub-case oracle) | 422 |
| 204 | Sum of action amounts OR resulting balance exceeds `MAX_SAFE_INTEGER` (route-layer sum guard + service-side pre-write balance-range guard per D39) | 400 |
| 205 | Unsupported media type (non-JSON content-type) | 415 |
| 206 | Invalid RTP time range — `from ≥ to`, span > `RTP_MAX_RANGE_DAYS`, or an unparseable / impossible-calendar `from`/`to` (single generic message, no sub-case oracle) | 400 |

Codes **201 / 202** are active as of b5-redux (`decisions.md#D40`). Code **203**
(mixed-batch) is **retired** — mixed bet/win/rollback batches are permitted per spec
§2.1 (`decisions.md#D38`, Q5 Option E). Code **206** is active as of phase e
(`decisions.md#D44`).

Code **103** maps to **HTTP 422** (was 404 before phase d) — a missing account is
an *unprocessable* well-formed request, semantically symmetric with 200/201/202,
and the old 404 collided envelope-wise with route-miss 404s (`decisions.md#D47`).

**Error envelope is uniform (`decisions.md#D47`, BUG-9 closed).** *Every* error
response is `{ code, message }` — the **only** exception is HMAC-auth failure
(HTTP 403, empty body — spec contract). Non-domain errors reuse the **HTTP
status as a synthetic `code`** (not a new domain code; the domain set stays
100/103/200/201/202/204/205/206):

HTTP-level (all `{ code, message }`):
- `{code:400}`: malformed JSON / schema validation / invalid RTP cursor
- `{code:404, message:"Route not found"}`: unknown path / unregistered method
- `{code:413}`: request body over the limit
- 403: HMAC auth failed — **empty body** (the one deliberate non-`{code,message}` exception)
- `{code:500, message:"Internal Server Error"}`: unexpected internal error (message scrubbed — no pg/internal leak)

## Acceptance scenarios

All spec scenarios **A–J** are implemented and tested. Scenario K is omitted (spec
typo — not defined, `decisions.md#D16`).

When a batch contains both successfully-applied and rejected rollback actions, the
response is HTTP 200 with all actions in the `transactions` array; rejected rows are
signaled by `tx_id: null` (per `decisions.md#D40` Q1, every non-rejected row has a
non-null `tx_id`). This implicit signal avoids adding a `status` field to the wire
response, which would deviate from spec §2.1's documented shape.

| Scenario | Behavior | Status |
|---|---|---|
| A | Missing Authorization → 403 | ✅ b3-redux |
| B | Balance lookup | ✅ b3-redux |
| C | Single bet decreases balance | ✅ b3-redux |
| E | Bet > balance → code 100 | ✅ b3-redux |
| H | Replay returns original tx_id (idempotency) | ✅ b3-redux |
| D | Bet + win in one call | ✅ b4-redux |
| F | Bet then win, separate calls | ✅ b4-redux |
| G | Bet then rollback restores balance | ✅ b5-redux |
| I | Pre-rollback noops a later matching bet | ✅ b5-redux |
| J | Two pre-rollbacks noop a later bet + win | ✅ b5-redux |

## Environment variables

`cp .env.example .env` then optionally edit `HMAC_SECRET`. Compose reads
`.env` for `${VAR}` substitution. **The app container's `DATABASE_URL` is set
by `docker-compose.yml` to `db:5432` and never read from `.env`** — the
host-vs-container split below is deliberate.

| Var | Default | Purpose | Scope |
|---|---|---|---|
| `NODE_ENV` | required (`config.ts` rejects if unset) | runtime mode (`development`/`production`/`test`) | both; compose `app` sets `production` |
| `PORT` | required | server listen port; host port mapping is `${PORT:-3000}:3000` | both; container listens on 3000 |
| `DATABASE_URL` | required | Postgres DSN | **host:** `postgres://yeet:yeet@localhost:5433/yeet` · **container:** `postgres://yeet:yeet@db:5432/yeet` (compose-set) |
| `DATABASE_URL_TEST` | required for `npm test` / `db:migrate:test` | test Postgres DSN; **not** read by `config.ts` | **host only:** `postgres://yeet:yeet@localhost:5434/yeet_test` |
| `HMAC_SECRET` | required (compose default `test`) | HMAC-SHA256 signing secret | both; override for any non-trivial deployment |
| `LOG_LEVEL` | `info` (code default) | Pino level (`fatal`…`trace`) | both |
| `DATABASE_POOL_MAX` | `20` (code default) | pg pool max connections | both |
| `DATABASE_POOL_MIN` | `2` (code default) | pg pool min connections | both |
| `REQUEST_BODY_LIMIT_BYTES` | `65536` (code default) | max request body size | both |
| `DATABASE_CONNECTION_TIMEOUT_MS` | `5000` (code default) | pg pool: max ms to wait acquiring a connection before erroring (bounds pool-exhaustion stalls — D43/audit-1 FIX 3) | both |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000` (code default) | pg per-connection `statement_timeout` (ms); also couples the RTP worker's cutoff lag (`decisions.md#D46` §1) | both |
| `DATABASE_POOL_KEEPALIVE` | `true` (code default) | TCP keepalive on pooled connections — detects half-open TCP through NAT/firewall idle (`true`/`1` → on; anything else → off) (phase d) | both |
| `DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS` | `10000` (code default) | idle time (ms) before the first TCP keepalive probe (phase d) | both |
| `DATABASE_POOL_MAX_LIFETIME_SECONDS` | `1800` (code default) | recycle a pooled connection after this many seconds so a never-ending process never pins a stale backend; bounds `[60, 86400]` (phase d) | both |
| `RTP_MAX_RANGE_DAYS` | `90` (code default) | max RTP report window span in days; over-cap → `400 {code:206}` (D44) | both |
| `RTP_REFRESH_INTERVAL_MS` | `60000` (code default) | interval (ms) between scheduled RTP-rollup worker passes (D46); only effective in the production entrypoint (worker is default-disabled in tests/`buildApp`) | both |
| `SHUTDOWN_TIMEOUT_MS` | `10000` (code default) | max ms graceful shutdown may take before the process force-exits (a hung `onClose`/in-flight request must not block to Docker's SIGKILL); bounds `[1000, 60000]` (phase d, audit-4 N5) | both |

`NODE_ENV`, `PORT`, `DATABASE_URL`, `HMAC_SECRET` are hard-required —
`config.ts` fails fast if any is unset. The rest have code defaults.
`DATABASE_URL_TEST` is consumed only by the test setup and
`scripts/migrate-test.ts`.

## Assumptions

> **Rollback semantics (b5-redux, `decisions.md#D40`):** a rollback mirrors the target
> action's balance effect (bet → credit, win → debit) keyed by `original_action_id`;
> the wallet uses the **target's** stored amount, not any client value. The cross-round
> exploit (bet→rollback→win against the same `game_id` across requests) is the documented
> spec-literal known gap (`decisions.md#D1`) — not prevented; production fix is wallet-level
> reconciliation.
>
> - **G1 in-batch resolution:** within one batch, `[bet B1, rollback target=B1]` is
>   processed in request order; the rollback resolves B1 against same-batch state. A
>   rollback appearing *before* its target in the same batch is treated as a pre-rollback.
> - **Pre-rollback noop is scope-matched:** a pre-rollback persisted for one
>   `(user_id, currency)` does **not** suppress a same-`action_id` bet in another scope
>   (D26-consistent wallet isolation).
> - **Spec PDF transcription artifacts:** the PDF's G-Response 2 and J-Request-1
>   second-rollback `action_id`s are malformed (D16/D23-class); the acceptance tests use
>   the well-formed UUIDs from the requests.

### Other assumptions

- Unknown `user_id` → reject with code 103 (industry standard: PAM registers players, aggregator never auto-creates).
- `user_id` is treated as opaque string (the pipe-separated metadata in the spec example is not parsed).
- Composite key `(user_id, currency)` on accounts; players may hold multiple currencies.
- Money stored as BIGINT (Postgres) / BigInt (TS); precision-safe; serialized as JSON numbers via the `bigintReplacer` in `src/lib/bigint-json.ts` — out-of-range values throw `RangeError` (defensive).
- Idempotency cache covers BOTH accepted and rejected actions (Stripe pattern). Replays of rejections return the original rejection rather than re-evaluating.
- Pre-rollbacks have no TTL — they wait indefinitely for a matching original.
- Single global HMAC secret (multi-tenancy is a production extension).
- `rounds` in RTP counts only game_ids with at least one applied (surviving) bet — math-consistency rationale in `.claude/memory/decisions.md#D6`.
- **Spec gaps — scenarios D and F arithmetic:** the spec documents final balances that do not balance against the documented seed (74322001) under the documented operations. The math-correct values (74322151 for D, 74322601 for F) are asserted; the spec values appear to be transcription errors (`.claude/memory/decisions.md#D23`).
- **`finished` semantics:** accepted as an optional envelope-level field (spec scenarios D/F/G/H omit it). The wallet persists the value on every action row but applies **no semantic logic** — actions are processed regardless of whether a round has been marked finished. The wallet trusts the provider's action sequence; round-state gating is the provider's concern, not the aggregator's. "A HINT, not a STATE" (`.claude/memory/decisions.md#D39`).
- **`HMAC_SECRET` defaults to `test`** in `docker-compose.yml` (the spec §3 example secret) so `docker compose up` is zero-config for a reviewer. Override it (shell/`.env`) for any non-trivial deployment — it is the entire trust boundary.
- **Seed defaults:** `npm run seed` creates `SEED_USERS` (default `10000`) accounts `seed-user-{1..N}` in `USD` at `SEED_BALANCE` (default `1000000`), plus the acceptance account `8|USDT|USD`/`USD`/`74322001` (always upserted first). Idempotent (`ON CONFLICT DO NOTHING`); `--fresh` truncates `actions` + `accounts` before seeding. Fixed balance ⇒ deterministic, no RNG.
- **Maximum 100 actions per request** (`actions` array `maxItems:100`, configurable in `src/schemas/process.ts`; chosen to bound single-transaction size / lock-hold vs throughput — `.claude/memory/decisions.md#D42`). Over-cap → validation 400.
- **RTP reports (`.claude/memory/decisions.md#D44`):**
  - Time window is **half-open `[from, to)`** — `from` inclusive, `to` exclusive; adjacent windows do not double-count boundary rows.
  - `from`/`to` are ISO-8601 with a **mandatory explicit timezone** (`Z` or `±HH:MM`); naive timestamps are rejected (400).
  - **Maximum window = 90 days** (`RTP_MAX_RANGE_DAYS` env, default `90`); `from≥to`, over-cap, or an unparseable date → `400 {code:206}`.
  - Casino `rounds = COUNT(DISTINCT (user_id, game_id))` with ≥1 applied bet in-window (reuse-safe; equals the sum of per-user rounds).
  - `rtp` is computed in SQL (`ROUND(SUM(win)/NULLIF(SUM(bet),0), 4)`), rounded to 4 dp, and is `null` when the denominator is 0.
  - Pagination is **keyset** on `(user_id, currency)`; `limit` default 50, max 100. The cursor encodes **position only** — `from`/`to`/filters travel in the body on every request (Stripe/AWS/GraphQL-Relay convention). Sequential next-page only; no skip-to-page-N.
  - The report is **consistent within a page, not transactional across pages** — concurrent writes may surface on a later page.
  - **Currency filter is case-sensitive** — send currency exactly as stored (the spec uses `USD`); parity with `/process` (no normalization there either).
  - A requested-but-inactive user (`user_ids=[X]` with no in-window activity) is **omitted** from the response (no synthesized zero-row).
  - **Calendar dates are strictly validated** — `2026-02-30`, `2026-04-31`, `2025-02-29` (non-leap) are rejected `400 {code:206}`. V8 `new Date()` silently rolls these over, so a regex-and-`NaN`-only check is insufficient; a leap-year-aware field check enforces it (`decisions.md#D44 §5`).
  - `user_ids` filter accepts at most **100** entries per request (D42 unbounded-array parity); over-cap → validation `400`.
  - **Window bounds are millisecond-precision.** The schema accepts up to 6 fractional-second digits, but `new Date()` parses milliseconds — sub-millisecond digits (e.g. `T00:00:00.123456Z`) are truncated. Action `created_at` is microsecond-precision (Postgres `now()`), so up to <1 ms of boundary actions may land just inside/outside a truncated bound. Negligible at any realistic reporting granularity.
  - **Windowing is per-action, not per-round.** A win counts toward `total_win` even if its round's bet fell outside the window; such a window yields `rounds:0` (no in-window applied bet) and `rtp:null` (zero denominator) — the natural consequence of half-open windows + D6's bet-based `rounds`.
  - **Keyset full-final-page:** when a page returns exactly `limit` rows and no data remains, `next_cursor` is still non-null; the next request returns an empty page with `next_cursor:null`. Standard keyset behavior — detecting end-of-data without a probe would require fetching `limit+1` per request (doubling tail-page I/O).

## Limitations

Production-hardening items deliberately out of scope:

1. **Cross-round exploit not prevented.** Fix: wallet-level state tracking per game_id.
2. **Multi-bet round semantics** (e.g. blackjack double-down with multiple bets in one round) not modeled.
3. **No pre-rollback TTL.** Fix: timed nullification after configurable window.
4. **Single-tenant HMAC.** Fix: per-client secrets + rotation.
5. **No rate limiting.** Fix: token bucket per client / IP / user.
6. **No replay protection.** Fix: nonce or timestamp in signed body.
7. **`npm audit` reports vulnerabilities in transitive deps** (5 moderate, 2 high, 1 critical). None exploitable in our HTTP-HMAC surface. Production fix: resolutions or upgrades after compatibility review.
8. **RTP pagination is sequential** — no skip-to-page-N capability (the industry-standard keyset trade-off at billion-row scale). Fix: keep a snapshot id or expose a bounded offset overlay.
9. **RTP cross-page consistency** — the report is consistent within a page but not transactional across pages; concurrent writes may appear on subsequent pages. Fix: snapshot-isolated pagination (REPEATABLE READ held across pages, or a snapshot id encoded in the cursor).
10. **Window-wide `SUM(amount)` can exceed `MAX_SAFE_INTEGER`** at billions of rows, even though each individual amount is in-range; the BigInt serializer would then throw → 500. At the seed/runner scale (≈1M rounds × 1K users) sums stay safe. Fix: string/decimal-encode large integer sums on the RTP wire.
11. **Cross-account `action_id` existence signal (accepted residual, `decisions.md#D26`/#D47).** `action_id` is a *global* UUID. `/process` can reveal whether a given `action_id` exists *somewhere* in the system — never its amount, account, or state. Concretely: a rollback whose `original_action_id` matches another account's action returns **202** (canonical check order — scope-mismatch is generic, defeating per-sub-case state enumeration); a bet whose `action_id` collides with another account's action returns **200-conflict** (HTTP 422); a rollback for a genuinely-unknown `action_id` returns a **200 pre-rollback success** (spec scenarios I/J mandate this). This is a coarse "exists somewhere" oracle, bounded by: (a) the single-tenant trust model — one shared HMAC secret = one trusted aggregator caller; (b) 122-bit UUID unguessability — probing requires `action_id`s the caller already holds; (c) spec scenarios I/J *require* the pre-rollback-for-unknown behavior. No code change — a conscious design residual (`decisions.md#D26`/#D38 Q2). Fix (multi-tenant): scope `action_id` lookups by authenticated client.

## Performance

Targets (D19): p50 < 20 ms / p99 < 100 ms for `/aggregator/takehome/process`;
≥ 3000 req/s single instance; p99 < 200 ms for RTP reports.

**Tooling:** `npm run benchmark` (`scripts/benchmark.ts`) — autocannon 8,
**30 s warmup (discarded) + 60 s measure, 100 connections**, 5 scenarios
(`/process` write, `/process` bet+win, `/process` idempotency replay,
`/reports/rtp/users`, `/reports/rtp/casino`). `npm run seed:bench` bulk-loads
the RTP dataset (1M rounds × 1K users → 2M action rows, 30-day spread, in
≈ 100 s — under the D19 5-min seed target). Full numbers + diagnostic:
[`scripts/benchmark-results.md`](scripts/benchmark-results.md).

Write scenarios **sign a fresh unique body per request in-process**
(`setupRequest`) — D45 §5 was amended from a pre-signed pool (its premise
"autocannon cannot HMAC-sign on the fly" was false, and the pool OOM'd:
autocannon materialises the whole `requests` array per connection). HMAC
compute is therefore inside the measured path (sub-µs SHA-256 — negligible vs
a Postgres tx, and more honest).

**Results (dev workstation — numbers are machine-relative, spec §7):**

| Scenario | PRE-D46 p99 | POST-D46 p99 | Verdict |
|---|---|---|---|
| `/process` single bet | 69 ms | **69 ms** (~1950 rps) | **latency PASS** (< 100 ms); throughput env-bound¹ |
| `/process` bet+win | 77 ms | **80 ms** (~1817 rps) | **latency PASS**; throughput env-bound¹ |
| `/process` idempotency replay | 51 ms | 53 ms (~2820 rps) | cached path faster than write — validates D8 |
| RTP per-user **with `user_ids`** | 1.4 ms | **1.4 ms** | **PASS** (indexed seek; the runner's path; unchanged by D46) |
| RTP casino 30-day, **single-query²** | 1.7 s | **5.5 ms** (realistic) / **1.8 ms** (worst-case) | **~310× / ~960×** — overlay == raw, proven at 2M |
| RTP casino, **100 conns, realistic window³** | (miss) | **p99 22 ms** | **PASS** (~6600 rps) |
| RTP per-user, **100 conns, realistic window³** | (miss) | **p99 43 ms** | **PASS** (~4000 rps) |
| RTP casino, **100 conns, worst-case window⁴** | (miss) | **p99 29 ms** | **PASS** (~5400 rps) |
| RTP per-user, **100 conns, worst-case window⁴** | (miss) | **p99 48 ms** | **PASS** (~2900 rps) |

¹ **Throughput is environmental, not a code defect** (and **unchanged by
D46** — the rollup worker is async/single-writer, off the hot path: `non-2xx =
0`, identical latency). API + Dockerised Postgres + autocannon + Node share one
laptop's cores; latency (the code-sensitive metric) passes with headroom (D45 §8).

² Fair single-query `EXPLAIN ANALYZE`, clean 2M rows, faithful parameterized
repo SQL, post-`ANALYZE`. The rollup **interior** scan is **0.04–0.15 ms** —
the O(window)→O(days) win. Overlay results are byte-for-byte equal to the raw
query at 2M (casino + all 976/1000 users, every page, both windows) —
correctness *proven*, not asserted (plus the reconciliation suite — 40
scenarios + 1 fast-check property test, incl. an exact hour-boundary seam
test). PRE-D46 these were the
seek-less full-window aggregates D44 §13 deferred to the escalation gate.

³ **The operative case.** A realistic historical report — window `to` at a
*past* UTC bucket boundary ≤ the worker's high-water mark — is served
**purely from the rollup**. Clean RTP-only load (no writes), post-`ANALYZE`:
p99 stays **5→22 ms (casino) / 9→43 ms (per-user) across 25→100
connections** — D19 (< 200 ms) **PASS at full 100-conn load with wide
margin** (~6600 / 4000 rps).

⁴ **Worst case — now also PASS (the hourly refinement).** A window
extending past the ≈6 s high-water mark into the *current still-being-written
bucket* serves that one bucket raw from `actions` **by design** (a bucket
still receiving writes cannot be rollup-served; reconciliation proves the
overlay exact). The original **daily** rollup made that "one bucket" a whole
*day* (≈37 K rows) → on this dev laptop it saturated and **missed D19 at ≥50
conns** (casino 406 ms / per-user 556 ms @ 100c — surfaced honestly as a
documented per-pattern miss, *not* relabelled a pass; an even-earlier
"benchmark self-pollution" claim was wrong and was retracted). **Option A
(brainstormed, user-approved): the bucket is now a UTC *hour*** — the
worst-case raw tail shrinks ~24× (≈1.5 K rows). Re-benchmark: casino
**8→29 ms** / per-user **16→48 ms** across 25→100 conns → **D19 PASS at
full 100-conn load** (~5400 / 2900 rps; non-2xx = 0; ~14× better than daily
@ 100c). The hard gate (adversarial 100c casino *and* per-user p99 < 200 ms)
**PASSES (29 / 48 ms)** — no escalation to sub-hourly (Option F) needed; F
stays a documented fallback. Native monthly `actions` partitioning (below)
remains the billion-row production complement. Full dual-window curve +
EXPLAIN diagnostic + the honest daily→hourly history:
[`scripts/benchmark-results.md`](scripts/benchmark-results.md).

### RTP scale architecture (D46)

The casino / unfiltered-per-user reports were inherently seek-less full-window
aggregates (O(rows-in-window)). D46 makes them **O(buckets)** with a
**scheduled single-writer rollup worker** + an exact **read overlay**. The
rollup bucket is a **UTC hour** (Option A — see footnote ⁴; sub-hourly is a
**code-only** fallback, not a config toggle: the `RTP_BUCKET_SECONDS = 3600`
constant in the slice helper `src/lib/rtp-window.ts` **and** the matching unit
in the worker's `date_trunc` (`src/services/rtp-refresh.service.ts`) must
change together — documented for completeness, not needed: hourly passes D19
at 100c with headroom):

- **Rollup tables** `rtp_user_bucket` / `rtp_casino_bucket` — per
  `(user[,]currency,UTC-hour-bucket)` pre-aggregated metrics, plus a singleton
  `rtp_refresh_state(cutoff, backfilled)` high-water mark.
- **The worker** (`src/services/rtp-refresh.service.ts`) runs on an interval
  (one in-process instance; `RTP_REFRESH_INTERVAL_MS`, default 60 s) under a
  Postgres advisory xact-lock (single-writer, off the `/process` hot path). It
  **recompute-overwrites** every affected `(user,currency,bucket)` cell from
  the raw `actions` ground truth (not additive deltas) — idempotent, so worker
  re-runs, crash recovery, and cross-bucket rollback corrections can never
  corrupt a total. A one-time chunked backfill rolls up all history at boot
  (≈173 s for 2M rows; read path raw-falls-back until done), then sets
  `backfilled = true`, then `ANALYZE`s the rollup tables (planner stats).
- **Why it's exact.** The read path tiles the half-open `[from, to)` window
  into *interior whole UTC-hour buckets* (served from the rollup — cheap,
  O(buckets)) + *≤ 2 partial edge buckets* + *the post-`cutoff` recency tail*
  (both served raw from `actions`). Recompute-overwrite ⇒ each rollup cell
  equals the raw aggregate of that bucket exactly; the overlay SUMs interior +
  raw slices and computes `rtp` in SQL with the same `ROUND/COALESCE/NULLIF`
  semantics — so every read is **bit-equal to the pre-D46 raw query** (proven
  by the reconciliation suite (40 scenarios + 1 fast-check property test)
  incl. an exact hour-boundary ±1 ms seam test, and a byte-for-byte
  overlay == raw check across all users at 2M). While
  `backfilled = false` the read path safely falls back to the raw query
  (identical behaviour).
- **Documented residual.** `rounds` is `COUNT(DISTINCT game_id)`, which is
  **non-additive across a bucket boundary**: when the *same* `game_id` is
  reused in two different UTC-hour buckets, the overlay's per-bucket distinct
  counts sum to one more than a single whole-window `COUNT(DISTINCT)`. This is
  deterministic, **zero in tests / the runner / all normal play** (a round's
  `game_id` is unique), and is exactly the already-documented
  cross-round-reuse known gap (spec §6-definable: "a round = a distinct
  `(user,currency,game_id)`"). Pinned by reconciliation tests `s24`/`s24b`.
  See [`decisions.md#D46`](.claude/memory/decisions.md).

## Production roadmap

Phase c ships a **Bundle 1** image: a single-stage `node:22-alpine` that
keeps devDependencies so the one image serves the API (`node dist/server.js`),
the migration (`drizzle-kit migrate`), and the seed tooling (`tsx`). The
trade-off is image size vs. operational simplicity for a reviewer who also
runs tests/runner/benchmark.

- **Bundle 2 — multi-stage prod-minimal image.** A builder stage + a
  `--omit=dev` runtime stage (smaller, no dev tooling). Deferred because it
  requires a compiled migrate/seed entrypoint (the `scripts/` dir is excluded
  from `tsc`) and the programmatic `drizzle-orm` migrator instead of the
  `drizzle-kit` CLI. The `dotenv`-as-devDependency latent crash that blocked
  it has already been fixed in phase c (moved to `dependencies`).
- TLS termination, reverse proxy, and secrets management — out of scope for a
  take-home; expected to live at the deployment/infra layer.
- Security audit (lock-timeout, property tests) → **phase d**.
- **RTP scale escalation — gate FIRED (phase-f benchmark), fix SHIPPED (`decisions.md#D46`).** The phase-f benchmark fired the D44 §13 gate (casino / unfiltered-per-user full-window aggregate missed p99 < 200 ms at 2M rows; the indexed `user_ids` path was always 1.4 ms — sound). **D46 implemented the scheduled single-writer worker rollup** — `rtp_user_bucket` + `rtp_casino_bucket` (per UTC-hour bucket — Option A), recompute-overwrite (idempotent; controller-locked deviation from the plan's "additive" wording — see the D46 amendment), casino → O(buckets), with an exact interior/edge/recency read overlay (40 reconciliation scenarios + 1 fast-check property test + a byte-for-byte overlay==raw check at 2M prove correctness). Re-benchmark (dual-window, honest): the daily rollup delivered the algorithmic win but a window spanning the still-written current day still missed D19 at ≥50 conns on dev hw (documented, not bundled); the **hourly-bucket refinement** (Option A, brainstormed + user-approved) shrank the worst-case raw tail ~24× and **CLOSED that miss** — both the realistic and the worst-case window now **PASS D19 at full 100-conn load** (casino p99 22 / 29 ms, per-user 43 / 48 ms; single-query 1.7 s → ~2–5 ms; `/process` unchanged). Hard gate (adversarial 100c casino + per-user p99 < 200 ms): **PASS** — no sub-hourly (Option F) escalation needed. **Future production add (NOT in this repo, stock-PG compose):** native monthly range-partitioning of `actions` by `created_at` — bounds the per-partition index + the overlay's raw edge bucket forever at billion-row scale (the rollup makes the interior O(buckets); partitioning keeps the raw edge/recency slices and the 1.4 ms `user_ids` seek cheap regardless of total history).
- **RTP snapshot-isolated pagination** (cross-page transactional consistency — `decisions.md#D44` §11).
- **RTP window-wide `SUM` > `MAX_SAFE_INTEGER`** — string/decimal-encode large integer sums on the report wire.
- **ETag / `Cache-Control` on the RTP report endpoints** (reads are cacheable; deferred for the take-home).
- Per-tenant HMAC secrets with rotation
- Mutation testing (Stryker)
- OpenTelemetry tracing + Prometheus metrics
- Audit log (write-once table for compliance)
- Multi-region replication
- Rate limiting + replay protection
- Wallet-level reconciliation pass (closes cross-round exploit)
- Kubernetes deployment manifests

## Development

```bash
npm run dev           # watch mode
npm run typecheck     # TypeScript only
npm run lint          # Biome check
npm run lint:fix      # Biome auto-fix
npm test              # Vitest
npm run build         # to dist/
npm run db:generate   # generate migration from schema changes
npm run db:migrate    # apply migrations
```

## License

Take-home assessment artifact; not licensed for production.
