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

The RTP game runner ships in **phase f** — no `runner` script exists yet.
See `.claude/memory/decisions.md#D19` for the methodology.

## Run RTP reports

The RTP report endpoints (`POST /reports/rtp/users`, `POST
/reports/rtp/casino`) ship in **phase e**. Scale strategy is tracked in
`.claude/memory/decisions.md#D37`.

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

Codes **201 / 202** are active as of b5-redux (`decisions.md#D40`). Code **203**
(mixed-batch) is **retired** — mixed bet/win/rollback batches are permitted per spec
§2.1 (`decisions.md#D38`, Q5 Option E).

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

Targets:
- p50 < 20ms, p99 < 100ms for `/aggregator/takehome/process`
- ≥ 3000 req/s single instance
- p99 < 200ms for RTP reports

Methodology: autocannon, 30s warmup + 60s measure, 100 connections. Benchmark
harness ships in **phase f** (`npm run benchmark` is a placeholder until
then); baselines will land in `.claude/memory/benchmarks.md`.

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
- Benchmark methodology + RTP scale tuning → **phase f** / **phase e**.
- **RTP scale escalation (if the phase-f benchmark misses p99 < 200 ms — `decisions.md#D37`/`#D44`):** `created_at`-range partitioning of `actions` (monthly); a `rtp_*_summary` materialized rollup by `(user_id, currency, day)`. Not built — Option A + the `actions_rtp_idx` partial covering index is the locked baseline.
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
