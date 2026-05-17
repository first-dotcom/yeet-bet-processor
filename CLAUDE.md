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

- `.claude/memory/decisions.md` — every spec-silent decision with rationale (D1–D45; D38 = wire-shape correction track, supersedes parts of D21/D25/D27/D28/D30/D31/D33; D39 = win + balance-range guard + `finished` optionality; D40 = b5-redux rollback — closes the rollback decision set, all scenarios A–J ship; D41 = Docker + seed tooling, phase c — closes D15; D42 = `actions` maxItems:100 cap; D43 = pre-phase-e audit cycle (audits 1–4) — UUID normalization, pool resilience, schema-CHECK canonical source, in-tx-throw discipline, in-batch rollback-of-rollback fix, 5xx scrub, Ajv fail-loud parity, envelope-surface enumeration; closes BUG-10..13, partially closes D18; D44 = RTP report endpoints — locks phase e: half-open `[from,to)` window, 90d cap (`RTP_MAX_RANGE_DAYS`), position-only keyset cursor `(user_id,currency)`, SQL-computed `rtp` (ROUND/NULLIF), casino rounds = COUNT(DISTINCT (user_id,game_id)), new ErrorCode 206 + `actions_rtp_idx`; closes D37; **D45** = game runner + benchmark — locks phase f: 5-tier slot table (E=0.95, σ=2.179), `--seed` deterministic runner, exact-invariant per-user verify, realistic self-seeding `seed:bench`, §9 miss tree. **f1 (runner) + f2 (benchmark+seed:bench) SHIPPED.** **§5 AMENDED (f2): pre-signed pool premise false + OOM'd → sign-on-the-fly (`setupRequest`); no pool/calibration; HMAC in measured path.** **D46** = RTP read-scale: phase-f benchmark fired the D44 §13 escalation gate (indexed `user_ids` path 1.4ms PASS; full-window casino/unfiltered miss). **SHIPPED (phase f 3/3) — see the D46 implementation amendment in decisions.md.** Scheduled single-writer worker (`rtp-refresh.service.ts`) **recompute-overwrites** `rtp_user_bucket`+`rtp_casino_bucket` per affected `(user,currency,UTC-hour-bucket)` (controller-locked deviation from §1 "additive"; idempotent; in-band `rtp_round` NOT built — recompute makes it unnecessary, same residual). Read overlay (`actions.repository.ts`+`lib/rtp-window.ts`, `RTP_BUCKET_SECONDS=3600`) = rollup interior buckets + raw ≤2 edge buckets + raw recency (`created_at>cutoff`); `backfilled` master-switch → raw fallback (worker default-DISABLED in tests). Watermark assert = `safetyMargin>0` (R1; plan's `margin>=stmt` was a defect). HAVING-gated per-bucket groups (reconciliation-caught phantom-zero-row bug, D44 §16). Reconciliation suite (40 scenarios + 1 fast-check property test, incl. an exact hour-boundary ±1ms seam test) + a byte-for-byte overlay==raw check at 2M (both windows, all users) prove correctness; s24/s24b pin the irreducible cross-**hour**-`game_id`-reuse `rounds` residual (§6-defined, zero in all normal play). Re-benchmark **dual-window**, EXPLAIN-driven (earlier "self-pollution" framing RETRACTED): interior scan 0.04–0.15ms; cost = the one most-recent un-settled bucket served raw by design. The **daily** rollup made that bucket a whole day → adversarial window-spanning-now MISSED D19 at ≥50c on dev hw (casino 406/per-user 556ms @100c — documented honestly, not bundled). **Option A (brainstormed, user-approved): bucket = UTC HOUR** → worst-case raw tail ÷24 → **BOTH realistic AND worst-case windows now PASS D19 at full 100-conn** (casino p99 22/29ms, per-user 43/48ms; single-query 1.7s→~2–5ms; ~5400/2900 rps; non-2xx=0). Hard gate (adversarial 100c casino+per-user p99<200ms) **PASS** — no sub-hourly (F) needed. `/process` p99 69/80ms unchanged (worker off hot path). Post-backfill `ANALYZE rtp_*_bucket` fix (D46 amendment pt 7). Boot-backfill ≈173s for 2M (×24 vs daily; one-shot, raw-falls-back meanwhile). D46 amendment pt 6 (daily finding) + pt 8 (hourly close). Native monthly `actions` partitioning = remaining production roadmap. **D47** = phase d 2/3 (API surface polish): 103 remapped HTTP 404→**422** (route-miss collision; code stays 103); **BUG-9 CLOSED** — every error is `{code,message}` (synthetic code = HTTP status for non-domain; 403 empty body the lone exception; 5xx scrub preserved); new `/ready` DB-checked readiness probe (`/health` stays liveness-only); HMAC_SECRET weak/short boot WARN (NODE_ENV≠test); cross-account `action_id` existence-signal documented accepted residual (amends D26).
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
- [x] Docker Compose boots clean (phase C) — Bundle 1 single-stage alpine; db+db_test+migrate(one-shot)+app; verified clean on a fresh volume. **Phase C DONE. Phase E (RTP) DONE. Phase F DONE: f1 (runner) + f2 (benchmark+seed:bench) + f3 (D46 scheduled rollup) — D46 SHIPPED (worker recompute-overwrite + read overlay + reconciliation gate: 40 scenarios + 1 fast-check property test, incl. an exact hour-boundary ±1ms seam test, + byte-for-byte overlay==raw proven at 2M, both windows, all users; hourly-bucket refinement (Option A) CLOSED the daily design's worst-case miss → BOTH realistic AND worst-case windows PASS D19 at full 100-conn (casino p99 22/29ms, per-user 43/48ms); hard gate (adversarial 100c <200ms) PASS; full suite green — count lives in test-results.txt (gitignored) per D43 §13). Next: phase d (security).**
- [x] Seed script creates accounts — `scripts/seed.ts`: 10k `seed-user-{i}` USD @ 1,000,000 + acceptance account; idempotent + `--fresh` (phase C); `scripts/seed-bench.ts` bulk RTP dataset (f2)
- [x] RTP runner ~95%, ±1% tolerance — `scripts/runner.ts` (phase f f1; D45; seed-pinned integration test)
- [~] Performance: process p99 69/80ms PASS (<100ms); throughput env-bound on dev laptop (~1900 rps — D45 §8, documented-not-a-code-defect); RTP per-user-`user_ids` 1.4ms PASS; **D46 hourly rollup: BOTH realistic AND worst-case windows PASS D19 at full 100-conn (casino p99 22/29ms, per-user 43/48ms; overlay==raw proven byte-for-byte at 2M, all users, both windows); hard gate (adversarial 100c <200ms) PASS — hourly refinement closed the daily design's worst-case miss (406/556→29/48ms @100c)** (scripts/benchmark-results.md + D46 amendment pt 6+8). [~] retained ONLY for the env-bound `/process` throughput caveat (RTP D19 fully met now).
- [ ] Security: HMAC constant-time, no secret in logs, parameterized SQL, no negative balance under load

## Quick reference

**File suffixes:** `.route.ts` (HTTP), `.service.ts` (logic), `.repository.ts` (SQL), `.spec.ts` (tests)

**Action types (redux track):** bet + cross-request idempotency = b3-redux ✓ · win + balance-range guard + `finished` optional = b4-redux ✓ · **rollback + pre-rollback + in-batch G1 target resolution = b5-redux ✓ (D40 — all scenarios A–J ship)**. Mixed bet+win+rollback batches permitted (D27 retired, Q5 Option E); code 203 retired; 204 reused for sum/balance overflow (D39); 201/202 active (D40). b6 eliminated — idempotency ships in b3-redux (scenario H is a bet replay).

**Action status enum:** `applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

**Error codes:**
- 100 = insufficient_funds
- 103 = account_not_found (HTTP 422 — D47, was 404; route-miss collision + symmetry with 200/201/202)
- 200 = idempotency_conflict
- 201 = rollback_of_rollback
- 202 = original_not_rollbackable
- 203 = RETIRED (was mixed_batch_types — D33 retired by D38; mixed bet/win/rollback batches permitted)
- 204 = amount_sum_overflow (Σ amounts or resulting balance > MAX_SAFE_INTEGER — D34/D39, HTTP 400)
- 205 = unsupported_media_type (non-JSON content-type — D35, HTTP 415)
- 206 = invalid_time_range (RTP from≥to, range > RTP_MAX_RANGE_DAYS, or unparseable from/to — D44, HTTP 400)

**HTTP mapping (uniform `{ code, message }` — BUG-9 closed, D47):**
- Domain errors → 4xx body `{ code, message }`
- Non-domain (validation/invalid-JSON/invalid-cursor 400, route-miss 404, body-limit 413, internal 500) → SAME `{ code, message }`, synthetic `code` = HTTP status (NOT a new ErrorCode); 5xx message scrubbed
- Auth → 403 empty body (the ONE deliberate exception)