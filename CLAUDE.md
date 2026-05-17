# CLAUDE.md — operating memory

## Project
Yeet Bet Processor — production-style bet processor: HMAC auth, idempotency, rollbacks, RTP reporting.

## File structure (authoritative — Claude Code MUST respect this layout)

\`\`\`
src/
├── server.ts                       # boot: register plugins + routes
├── config.ts                       # env validation via TypeBox
├── plugins/                        # cross-cutting Fastify plugins
│   ├── db.ts
│   ├── hmac.ts
│   └── error-handler.ts
├── routes/                         # HTTP layer — thin handlers
│   ├── process.route.ts
│   ├── rtp-users.route.ts
│   ├── rtp-casino.route.ts
│   └── health.route.ts
├── services/                       # business logic
│   ├── wallet.service.ts
│   └── rtp.service.ts
├── models/                         # domain types + pure operations
│   ├── account.ts
│   ├── action.ts
│   └── transaction.ts
├── db/                             # data access
│   ├── client.ts
│   ├── schema.ts
│   ├── accounts.repository.ts
│   └── actions.repository.ts
├── schemas/                        # TypeBox API contracts (centralized)
│   ├── common.ts
│   ├── process.ts
│   └── rtp.ts
└── lib/                            # pure utilities
    ├── bigint-json.ts
    └── hmac.ts
\`\`\`

## Layer rules (enforced)

- `routes/` imports from `services/`, `schemas/`, `plugins/`. NEVER imports `db/`. NEVER contains SQL.
- `services/` imports from `models/`, `db/*.repository.ts`. NEVER imports Fastify, `routes/`.
- `models/` imports nothing internal. Pure types + pure functions.
- `db/*.repository.ts` imports `db/schema.ts`, `models/` (types). NEVER imports `services/`, `routes/`, Fastify.
- `schemas/` imports nothing internal.
- `plugins/` is the only place that integrates Fastify with non-Fastify code.
- `lib/` is the only place safe to import from anywhere.

## Stack

TypeScript, Node 22+, Fastify 5, Drizzle + node-postgres, PostgreSQL 16, TypeBox, Vitest + fast-check, Pino, autocannon.

**Test isolation:** dedicated `db_test` Postgres container (host port 5434, db `yeet_test`, tmpfs volume); tests resolve `DATABASE_URL_TEST` exclusively. See patterns.md → "Test database isolation".

## Memory — read before implementing

- `.claude/memory/decisions.md` — every spec-silent decision with rationale (D1–D45; D38 = wire-shape correction track, supersedes parts of D21/D25/D27/D28/D30/D31/D33; D39 = win + balance-range guard + `finished` optionality; D40 = b5-redux rollback — closes the rollback decision set, all scenarios A–J ship; D41 = Docker + seed tooling, phase c — closes D15; D42 = `actions` maxItems:100 cap; D43 = pre-phase-e audit cycle (audits 1–4) — UUID normalization, pool resilience, schema-CHECK canonical source, in-tx-throw discipline, in-batch rollback-of-rollback fix, 5xx scrub, Ajv fail-loud parity, envelope-surface enumeration; closes BUG-10..13, partially closes D18; D44 = RTP report endpoints — locks phase e: half-open `[from,to)` window, 90d cap (`RTP_MAX_RANGE_DAYS`), position-only keyset cursor `(user_id,currency)`, SQL-computed `rtp` (ROUND/NULLIF), casino rounds = COUNT(DISTINCT (user_id,game_id)), new ErrorCode 206 + `actions_rtp_idx`; closes D37; **D45** = game runner + benchmark — locks phase f: 5-tier slot table (E=0.95, σ=2.179), `--seed` deterministic runner, exact-invariant per-user verify, realistic self-seeding `seed:bench`, §9 miss tree. **f1 (runner) + f2 (benchmark+seed:bench) SHIPPED.** **§5 AMENDED (f2): pre-signed pool premise false + OOM'd → sign-on-the-fly (`setupRequest`); no pool/calibration; HMAC in measured path.** **D46** = RTP read-scale: phase-f benchmark **fired the D44 §13 escalation gate** (indexed `user_ids` path 1.4ms PASS; full-window casino/unfiltered miss — casino 1.7s@30d/9.5s-load). **Fix LOCKED, NOT YET IMPLEMENTED (fresh session):** scheduled single-writer worker rollup (`rtp_user_daily`+`rtp_casino_daily`, additive totals incl. cross-day rollback, casino→O(days)) + in-band round-entity `rtp_round` (PK eliminates DISTINCT → additive exact `rounds`; residual = documented cross-round-reuse gap) + monthly `actions` partitioning (prod add). READ FIRST.
- `.claude/memory/patterns.md` — code patterns to follow.
- `.claude/memory/bugs.md` — gotchas to avoid (populated over time).
- `.claude/memory/benchmarks.md` — performance baselines (populated after benchmarks).

## Requirements checklist

- [x] HMAC-SHA256 over raw bytes, constant-time, 403 on failure
- [x] POST /aggregator/takehome/process — WIRE-SHAPE CORRECTION TRACK complete. balance lookup b2 ✓; bet + envelope + cross-request idempotency b3-redux ✓; win + balance-range guard + `finished` optional b4-redux ✓; **rollback + pre-rollback + in-batch G1 = b5-redux ✓ (all spec scenarios A–J implemented)**. b6 eliminated. See [[decisions#D38]], [[decisions#D39]], [[decisions#D40]].
- [x] POST /reports/rtp/users — per-user RTP (phase e — D44; keyset cursor, currency/user_ids filters)
- [x] POST /reports/rtp/casino — casino-wide RTP (phase e — D44; one row per currency, no pagination)
- [x] GET /health — unauthenticated
- [x] Atomic batch per request (single Postgres transaction)
- [x] Bet/win/rollback semantics per spec §2.1 (bet b3; win b4; rollback+pre-rollback b5)
- [x] Pre-rollback (rollback before original → original noop'd) — b5 (b7 absorbed into b5)
- [x] Idempotency on action_id; rejection cached (Stripe pattern) — b3-redux (bet) / b4 (win) / b5-redux (rollback, action-type-discriminated identity tuple)
- [ ] Non-negative balance globally
- [x] Cross-round exploit documented as known gap with failing test (test/integration/process.spec.ts → d1_cross_round_exploit_documented_as_known_gap)
- [x] RTP excludes rolled-back from sums; rolled-back tracked separately (phase e — D44 §9)
- [x] T8: rounds = unique game_ids with ≥1 surviving applied bet (phase e — D44 §8; casino = `COUNT(DISTINCT (user_id,game_id))`)
- [x] Docker Compose boots clean (phase C) — Bundle 1 single-stage alpine; db+db_test+migrate(one-shot)+app; verified clean on a fresh volume. **Phase C DONE. Phase E (RTP) DONE. Phase F: f1 (runner) + f2 (benchmark+seed:bench) DONE; benchmark fired the D44 §13 RTP-scale gate → D46 fix LOCKED, NOT YET IMPLEMENTED (fresh session). Next: implement D46 (scheduled worker rollup + round-entity) → phase d (security).**
- [x] Seed script creates accounts — `scripts/seed.ts`: 10k `seed-user-{i}` USD @ 1,000,000 + acceptance account; idempotent + `--fresh` (phase C); `scripts/seed-bench.ts` bulk RTP dataset (f2)
- [x] RTP runner ~95%, ±1% tolerance — `scripts/runner.ts` (phase f f1; D45; seed-pinned integration test)
- [~] Performance: process p99 69/77ms PASS (<100ms); throughput env-bound on dev laptop (1925/1814 rps — D45 §8); RTP per-user-`user_ids` 1.4ms PASS; **casino/unfiltered RTP miss → D46 fix locked, ships next** (phase f f2 — benchmark+results shipped)
- [ ] Security: HMAC constant-time, no secret in logs, parameterized SQL, no negative balance under load

## Quick reference

**File suffixes:** `.route.ts` (HTTP), `.service.ts` (logic), `.repository.ts` (SQL), `.spec.ts` (tests)

**Action types (redux track):** bet + cross-request idempotency = b3-redux ✓ · win + balance-range guard + `finished` optional = b4-redux ✓ · **rollback + pre-rollback + in-batch G1 target resolution = b5-redux ✓ (D40 — all scenarios A–J ship)**. Mixed bet+win+rollback batches permitted (D27 retired, Q5 Option E); code 203 retired; 204 reused for sum/balance overflow (D39); 201/202 active (D40). b6 eliminated — idempotency ships in b3-redux (scenario H is a bet replay).

**Action status enum:** `applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

**Error codes:**
- 100 = insufficient_funds
- 103 = account_not_found
- 200 = idempotency_conflict
- 201 = rollback_of_rollback
- 202 = original_not_rollbackable
- 203 = RETIRED (was mixed_batch_types — D33 retired by D38; mixed bet/win/rollback batches permitted)
- 204 = amount_sum_overflow (Σ amounts or resulting balance > MAX_SAFE_INTEGER — D34/D39, HTTP 400)
- 205 = unsupported_media_type (non-JSON content-type — D35, HTTP 415)
- 206 = invalid_time_range (RTP from≥to, range > RTP_MAX_RANGE_DAYS, or unparseable from/to — D44, HTTP 400)

**HTTP mapping:**
- Domain errors → 4xx body `{ code, message }`
- Validation → 400
- Auth → 403 empty body
- Internal → 500