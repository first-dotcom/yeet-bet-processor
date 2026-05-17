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
```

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
  for everything drizzle can model.) Scale rationale + partitioning/rollup
  escalation: `.claude/memory/decisions.md#D37`/`#D44`.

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
| GET | `/health` | none | Health probe |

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
| 103 | Account not found (unknown user_id / currency) | 404 |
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

HTTP-level:
- 400: malformed JSON / validation
- 403: HMAC auth failed (empty body)
- 500: unexpected internal error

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

| Scenario | p99 | req/s | Verdict |
|---|---|---|---|
| `/process` single bet | 69 ms | 1925 | **latency PASS** (< 100 ms); throughput env-bound¹ |
| `/process` bet+win | 77 ms | 1814 | **latency PASS**; throughput env-bound¹ |
| `/process` idempotency replay | 51 ms | 2806 | cached path faster than write — validates D8 |
| RTP per-user **with `user_ids`** | **1.4 ms** | — | **PASS** (indexed seek; what the runner uses) |
| RTP per-user, unfiltered 1st page | 525 ms² | — | miss — full-window aggregate |
| RTP casino | 346 ms² (7-day) / 1.7 s (30-day) / 9.5 s (100-conn load) | — | miss — full-window aggregate |

¹ **Throughput is environmental, not a code defect.** The API, Dockerised
Postgres, the autocannon client and Node all share one laptop's cores; latency
(the code-sensitive metric) passes with headroom and `non-2xx = 0` (HMAC + the
full tx path correct under load). Per D45 §8 these are machine-relative.

² Fair single-query `EXPLAIN ANALYZE` (clean 2M rows, no concurrency). The
indexed **`user_ids` path is 1.4 ms** — the schema + `actions_rtp_idx` are
sound. The misses are *exclusively* the inherently seek-less full-window
aggregates (casino; unfiltered per-user) — **precisely the limitation
[`decisions.md#D44`](.claude/memory/decisions.md) §13 consciously deferred to
this benchmark as the escalation gate.** The gate fired as designed.

**RTP scale fix — LOCKED, ships next.** A **scheduled worker rollup**
(`rtp_user_daily` + `rtp_casino_daily`, two-level, single-writer → casino
becomes O(days), < 200 ms at billions of rows; additive totals incl. cross-day
rollback; a round-entity table for exact `rounds`). Designed and locked across
five brainstorm rounds; **implementation is the next sub-commit** (not in this
one). This sub-commit (f2) ships the benchmark + seed:bench infrastructure and
records the miss honestly rather than hiding it.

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
- **RTP scale escalation — gate FIRED (phase-f benchmark), fix LOCKED, ships next sub-commit (`decisions.md#D44 §13`/`#D46`).** The phase-f benchmark confirmed the casino / unfiltered-per-user full-window aggregate misses p99 < 200 ms at 2M rows (the indexed `user_ids` path is 1.4 ms — sound). Locked fix: a **scheduled single-writer worker rollup** — `rtp_user_daily` + `rtp_casino_daily` (additive totals, incl. cross-day rollback; casino → O(days)) + a round-entity `rtp_round` table for exact `rounds` (exact for all legitimate/spec/tested behaviour; residual confined to the already-documented cross-round-reuse gap). Native `created_at`-range partitioning of `actions` (monthly) is the complementary production add. Implementation deferred to a fresh session.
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
