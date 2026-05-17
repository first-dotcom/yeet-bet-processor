# CLAUDE.md — operating memory

## Project
Yeet Bet Processor — production-style bet processor: HMAC auth, idempotency, rollbacks, RTP reporting.

## File structure (authoritative — Claude Code MUST respect this layout)

```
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
```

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

- `.claude/memory/decisions.md` — every spec-silent decision with rationale (D1–D47). Read this for full context; the index below is a pointer, not a substitute.
- `.claude/memory/patterns.md` — code patterns to follow.
- `.claude/memory/bugs.md` — gotchas to avoid (BUG-1..13, all CLOSED/RESOLVED).
- `.claude/memory/benchmarks.md` — performance baselines.

**Decision index (one line each — see decisions.md for the entry):**

- D1–D17 — foundational, closed: rollback semantics (D1, cross-round known gap), account model (D2/D3), error codes (D5), rounds rule (D6/T8), idempotency (D7/D8), HMAC-in-parser (D17).
- D18 — test strategy; fast-check deferred to phase d/f (amended).
- D19 — performance targets (process p99<100ms / ≥3000rps; RTP p99<200ms).
- D20–D36 — bet/win/rollback contract: batch atomicity (D21), win permissive (D22), spec arithmetic drift D/F (D23), non-JSON 415 (D24), rollback state table (D25/D29), cross-scope 202 (D26), pre-rollback (D30), schemas (D31/D32), codes 204/205 (D34/D35). D27/D33 RETIRED, D28 ABSORBED (all by D38).
- D37 — RTP scale strategy deferred to phase e (closed by D44).
- D38 — wire-shape correction track; supersedes parts of D21/D25/D27/D28/D30/D31/D33.
- D39 — win + balance-range guard + `finished` optional.
- D40 — b5-redux rollback; closes the rollback set, scenarios A–J ship.
- D41 — Docker + seed tooling (phase c); closes D15.
- D42 — `actions` maxItems:100 cap.
- D43 — pre-phase-e audit cycle (1–4); closes BUG-10..13, partially closes D18.
- D44 — RTP report endpoints (phase e); closes D37. New code 206.
- D45 — game runner + benchmark (phase f). §5 AMENDED (f2: sign-on-the-fly).
- D46 — RTP read-scale: scheduled hourly-bucket rollup + read overlay. SHIPPED (phase f 3/3); see the D46 implementation amendment.
- D47 — phase d 2/3 API polish: 103 → HTTP 422; BUG-9 closed (uniform `{code,message}`); `/ready` probe; HMAC_SECRET weak-boot WARN.

## Requirements checklist

- [x] HMAC-SHA256 over raw bytes, constant-time, 403 on failure
- [x] POST /aggregator/takehome/process — wire-shape correction track complete (balance b2 / bet+idempotency b3-redux / win b4-redux / rollback+pre-rollback+in-batch b5-redux; all scenarios A–J). See [[decisions#D38]], [[decisions#D39]], [[decisions#D40]].
- [x] POST /reports/rtp/users — per-user RTP (D44; keyset cursor, currency/user_ids filters)
- [x] POST /reports/rtp/casino — casino-wide RTP (D44; one row per currency, no pagination)
- [x] GET /health — unauthenticated
- [x] Atomic batch per request (single Postgres transaction)
- [x] Bet/win/rollback semantics per spec §2.1
- [x] Pre-rollback (rollback before original → original noop'd) — b5
- [x] Idempotency on action_id; rejection cached (Stripe pattern) — action-type-discriminated identity tuple
- [ ] Non-negative balance globally
- [x] Cross-round exploit documented as known gap with failing test (`process.spec.ts → d1_cross_round_exploit_documented_as_known_gap`)
- [x] RTP excludes rolled-back from sums; rolled-back tracked separately (D44 §9)
- [x] T8: rounds = unique game_ids with ≥1 surviving applied bet (D44 §8; casino = `COUNT(DISTINCT (user_id,game_id))`)
- [x] Docker Compose boots clean (phase C, D41)
- [x] Seed script creates accounts — `scripts/seed.ts` (idempotent + `--fresh`); `scripts/seed-bench.ts` bulk RTP dataset (f2)
- [x] RTP runner ~95%, ±1% tolerance — `scripts/runner.ts` (D45)
- [~] Performance: process p99 PASS (<100ms); throughput env-bound on dev laptop (D45 §8 — documented, not a code defect); RTP hourly rollup PASSES D19 at full 100-conn for BOTH realistic and adversarial windows (D46 amendment pt 8). `[~]` retained only for the env-bound `/process` throughput caveat.
- [ ] Security: HMAC constant-time, no secret in logs, parameterized SQL, no negative balance under load

**Phase status:** A–F + d complete. **Phase 3 (submission polish) in flight: 3a internal .md polish → 3b README → 3c source comments.** Absolute test counts live in `test-results.txt` (gitignored) per [[decisions#D43]] sub-decision 13 — committed docs stay count-free. Native monthly `actions` partitioning = remaining production roadmap (D46 §4).

## Quick reference

**File suffixes:** `.route.ts` (HTTP), `.service.ts` (logic), `.repository.ts` (SQL), `.spec.ts` (tests)

**Action status enum:** `applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

**Action types:** mixed bet+win+rollback batches permitted (D27 retired, D38). bet/win + rollback all ship (b3/b4/b5-redux). b6 eliminated — idempotency ships in b3-redux (scenario H is a bet replay).

**Error codes:**
- 100 = insufficient_funds (HTTP 400)
- 103 = account_not_found (HTTP **422** — D47, was 404)
- 200 = idempotency_conflict (HTTP 422)
- 201 = rollback_of_rollback (HTTP 422)
- 202 = original_not_rollbackable (HTTP 422)
- 203 = RETIRED (was mixed_batch_types — D33 retired by D38)
- 204 = amount_sum_overflow (Σ amounts or resulting balance > MAX_SAFE_INTEGER — D34/D39, HTTP 400)
- 205 = unsupported_media_type (non-JSON content-type — D35, HTTP 415)
- 206 = invalid_time_range (RTP from≥to, range > RTP_MAX_RANGE_DAYS, or unparseable — D44, HTTP 400)

**HTTP mapping (uniform `{ code, message }` — BUG-9 closed, D47):**
- Domain errors → 4xx body `{ code, message }`
- Non-domain (validation / invalid-JSON / invalid-cursor 400, route-miss 404, body-limit 413, internal 500) → SAME `{ code, message }`, synthetic `code` = HTTP status (NOT a new ErrorCode); 5xx message scrubbed
- Auth → 403 empty body (the ONE deliberate exception)
