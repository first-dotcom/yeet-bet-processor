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

## Memory — read before implementing

- `.claude/memory/decisions.md` — every spec-silent decision with rationale (D1–D19). READ FIRST.
- `.claude/memory/patterns.md` — code patterns to follow.
- `.claude/memory/bugs.md` — gotchas to avoid (populated over time).
- `.claude/memory/benchmarks.md` — performance baselines (populated after benchmarks).

## Requirements checklist

- [x] HMAC-SHA256 over raw bytes, constant-time, 403 on failure
- [~] POST /aggregator/takehome/process — actions + balance lookup (balance lookup done in b2; actions in b3+)
- [ ] POST /reports/rtp/users — per-user RTP
- [ ] POST /reports/rtp/casino — casino-wide RTP
- [x] GET /health — unauthenticated
- [ ] Atomic batch per request (single Postgres transaction)
- [ ] Bet/win/rollback semantics per spec §2.1
- [ ] Pre-rollback (rollback before original → original noop'd)
- [ ] Idempotency on action_id; rejection cached (Stripe pattern)
- [ ] Non-negative balance globally
- [ ] Cross-round exploit documented as known gap with failing test
- [ ] RTP excludes rolled-back from sums; rolled-back tracked separately
- [ ] T8: rounds = unique game_ids with ≥1 surviving applied bet
- [ ] Docker Compose boots clean (phase C)
- [ ] Seed script creates accounts
- [ ] RTP runner ~95%, ±1% tolerance
- [ ] Performance: p99 < 100ms process, ≥ 3000 req/s
- [ ] Security: HMAC constant-time, no secret in logs, parameterized SQL, no negative balance under load

## Quick reference

**File suffixes:** `.route.ts` (HTTP), `.service.ts` (logic), `.repository.ts` (SQL), `.spec.ts` (tests)

**Action status enum:** `applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

**Error codes:**
- 100 = insufficient_funds
- 103 = account_not_found
- 200 = idempotency_conflict
- 201 = rollback_of_rollback
- 202 = original_not_rollbackable

**HTTP mapping:**
- Domain errors → 4xx body `{ code, message }`
- Validation → 400
- Auth → 403 empty body
- Internal → 500