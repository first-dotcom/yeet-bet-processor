# CLAUDE.md — operating memory

## Project
Yeet Bet Processor — production-style bet processor: HMAC auth, idempotency, rollbacks, RTP reporting.

## File structure (authoritative — Claude Code MUST respect this layout)

\`\`\`
src/
├── server.ts                       # boot: register plugins + routes
├── config.ts                       # env validation via TypeBox
├── plugins/                        # cross-cutting Fastify plugins
│   ├── db.ts                       # decorates app.db (Drizzle)
│   ├── hmac.ts                     # contentTypeParser w/ HMAC verify
│   └── error-handler.ts            # domain error → HTTP mapping
├── routes/                         # HTTP layer — thin handlers
│   ├── process.route.ts            # POST /aggregator/takehome/process
│   ├── rtp-users.route.ts          # POST /reports/rtp/users
│   ├── rtp-casino.route.ts         # POST /reports/rtp/casino
│   └── health.route.ts             # GET /health
├── services/                       # business logic
│   ├── wallet.service.ts           # action processing
│   └── rtp.service.ts              # RTP aggregation
├── models/                         # domain types + pure operations
│   ├── account.ts
│   ├── action.ts
│   └── transaction.ts
├── db/                             # data access
│   ├── client.ts                   # pg pool + Drizzle init
│   ├── schema.ts                   # Drizzle tables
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

**Layer rules (Claude Code MUST follow):**
- `routes/` imports from `services/`, `schemas/`, `plugins/`. NEVER imports `db/` directly. NEVER contains SQL.
- `services/` imports from `models/`, `db/*.repository.ts`. NEVER imports Fastify, `routes/`.
- `models/` imports nothing internal. Pure types + pure functions.
- `db/*.repository.ts` imports from `db/schema.ts`, `models/` (types only), Drizzle. NEVER imports `services/`, `routes/`, Fastify.
- `schemas/` imports nothing internal. TypeBox schemas only.
- `plugins/` is the only place that integrates Fastify with framework-agnostic code.
- `lib/` is the only place safe to import from anywhere.

New route → new file in `routes/`, register in `server.ts`.
New service operation → method on existing service file.
New DB table → edit `db/schema.ts`, regenerate migration, add repository.
New TypeBox schema → file in `schemas/`.

## Stack
TypeScript, Node 22+, Fastify 5, Drizzle + node-postgres, PostgreSQL 16, TypeBox, Vitest + fast-check, Pino, autocannon.

## Requirements checklist
- [ ] HMAC-SHA256 over raw bytes, constant-time, 403 on failure
- [ ] POST /aggregator/takehome/process — actions + balance lookup
- [ ] POST /reports/rtp/users — per-user RTP
- [ ] POST /reports/rtp/casino — casino-wide RTP
- [ ] GET /health — unauthenticated
- [ ] Atomic batch per request (single Postgres transaction)
- [ ] Bet/win/rollback semantics per spec §2.1
- [ ] Pre-rollback (rollback before original → original noop'd)
- [ ] Idempotency on action_id; rejection cached (Stripe pattern)
- [ ] Non-negative balance globally
- [ ] Cross-round exploit (Story 1) documented as known gap
- [ ] RTP excludes rolled-back from sums; rolled-back tracked separately
- [ ] T8: rounds = unique game_ids with ≥1 surviving applied bet
- [ ] Docker Compose boots clean
- [ ] Seed script creates accounts
- [ ] RTP runner ~95%, ±1% tolerance
- [ ] Performance: p99 < 100ms process, ≥3000 req/s
- [ ] Security: HMAC constant-time, no secret in logs, parameterized SQL, no negative balance under load

## Memory

### Patterns
- HMAC inside `addContentTypeParser` BEFORE JSON.parse; never via onRequest/preValidation hook
- `SELECT … FOR UPDATE` on accounts(user_id, currency) inside transaction for all writes
- BigInt for money columns; custom JSON serializer at response boundary
- Error codes (100/103/200/201/202) in body for 4xx domain rejections; HTTP 400/403 for transport/validation

### Naming
- accounts(user_id TEXT, currency TEXT, balance BIGINT NOT NULL, PRIMARY KEY (user_id, currency))
- actions(action_id UUID PRIMARY KEY, user_id, currency, game_id, action_type, amount, original_action_id, status, tx_id, error_code, created_at)
- action.status enum: applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback
- File suffixes: `.route.ts`, `.service.ts`, `.repository.ts` (explicit, greppable)

### Test structure
- test/unit/      — service-level pure tests (one file per service)
- test/integration/ — HTTP + DB end-to-end against running app + db (one file per route)
- test/properties/ — fast-check invariants

### Recurring bugs to avoid
(populated as we hit them)

### Performance baselines
(populated after benchmarks)

### Security decisions
- HMAC_SECRET min length 1 in config (spec example uses 4-char "test"); README warns prod needs strong secret
- Pino redacts req.headers.authorization
- All SQL via Drizzle parameterized
- timingSafeEqual with length pre-check

## Decisions log (spec-silent items resolved)
- Rollback: Story 1 spec-literal; cross-round (bet→rollback→win) documented as known gap with industry rationale
- Unknown user → reject code 103
- (user_id, currency) composite PK on accounts
- POST for RTP endpoints (HMAC over body, spec-compliant)
- T8: rounds counts only game_ids with ≥1 surviving applied bet (math-consistency)
- Error codes: 100 insufficient_funds | 103 account_not_found | 200 idempotency_conflict | 201 rollback_of_rollback | 202 original_not_rollback-able
- Rejected actions cached (Stripe pattern); replay of rejected returns same rejection