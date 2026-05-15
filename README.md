# Yeet Bet Processor

Production-style bet processor for casino aggregator integration. Single endpoint `/aggregator/takehome/process` handles bets, wins, cross-request idempotency, and balance lookups under HMAC-SHA256 authentication (**b4-redux** current; rollbacks + pre-rollback = b5-redux). Separate endpoints serve RTP (return-to-player) reports.

## Quick start

Prerequisites: Node 22+, Docker.

\`\`\`bash
cp .env.example .env
npm install
docker compose up -d              # Postgres on host port 5433
npm run db:migrate                # apply schema
npm run seed                      # acceptance test account
npm run dev                       # API on port 3000
\`\`\`

Verify:

\`\`\`bash
curl localhost:3000/health
\`\`\`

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

\`\`\`
Authorization: HMAC-SHA256 <64-char-lowercase-hex>
\`\`\`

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
| 204 | Sum of action amounts OR resulting balance exceeds `MAX_SAFE_INTEGER` (route-layer sum guard + service-side pre-write balance-range guard per D39) | 400 |
| 205 | Unsupported media type (non-JSON content-type) | 415 |

Codes **201 / 202** (rollback errors) are reserved for b5-redux and not yet active. Code
**203** (mixed-batch) is **retired** — mixed bet/win/rollback batches are permitted per spec
§2.1 (`decisions.md#D38`, Q5 Option E).

HTTP-level:
- 400: malformed JSON / validation
- 403: HMAC auth failed (empty body)
- 500: unexpected internal error

## Acceptance scenarios

b4-redux implements and tests scenarios **A, B, C, D, E, F, H**. G/I/J (rollback /
pre-rollback) arrive in b5-redux. Scenario K is omitted (spec typo — not defined).

| Scenario | Behavior | Status |
|---|---|---|
| A | Missing Authorization → 403 | ✅ b3-redux |
| B | Balance lookup | ✅ b3-redux |
| C | Single bet decreases balance | ✅ b3-redux |
| E | Bet > balance → code 100 | ✅ b3-redux |
| H | Replay returns original tx_id (idempotency) | ✅ b3-redux |
| D | Bet + win in one call | ✅ b4-redux |
| F | Bet then win, separate calls | ✅ b4-redux |
| G | Bet then rollback restores balance | ⏳ b5-redux |
| I | Pre-rollback noops a later matching bet | ⏳ b5-redux |
| J | Two pre-rollbacks noop a later bet + win | ⏳ b5-redux |

## Assumptions

> Rollback / pre-rollback semantics and the cross-round-exploit known-gap (D1) land with
> b5-redux. They are intentionally not described here while rollback is unimplemented.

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

## Limitations

Production-hardening items deliberately out of scope:

1. **Cross-round exploit not prevented.** Fix: wallet-level state tracking per game_id.
2. **Multi-bet round semantics** (e.g. blackjack double-down with multiple bets in one round) not modeled.
3. **No pre-rollback TTL.** Fix: timed nullification after configurable window.
4. **Single-tenant HMAC.** Fix: per-client secrets + rotation.
5. **No rate limiting.** Fix: token bucket per client / IP / user.
6. **No replay protection.** Fix: nonce or timestamp in signed body.
7. **`npm audit` reports vulnerabilities in transitive deps** (5 moderate, 2 high, 1 critical). None exploitable in our HTTP-HMAC surface. Production fix: resolutions or upgrades after compatibility review.

## Performance

Targets:
- p50 < 20ms, p99 < 100ms for `/aggregator/takehome/process`
- ≥ 3000 req/s single instance
- p99 < 200ms for RTP reports

Methodology: autocannon, 30s warmup + 60s measure, 100 connections.

Run: `npm run benchmark`. Baselines in `.claude/memory/benchmarks.md`.

## RTP runner

Simulates traffic targeting ~95% RTP within ±1% tolerance.

Run: `npm run runner`.

## Production roadmap

- Per-tenant HMAC secrets with rotation
- Mutation testing (Stryker)
- OpenTelemetry tracing + Prometheus metrics
- Audit log (write-once table for compliance)
- Multi-region replication
- Rate limiting + replay protection
- Wallet-level reconciliation pass (closes cross-round exploit)
- Kubernetes deployment manifests

## Development

\`\`\`bash
npm run dev           # watch mode
npm run typecheck     # TypeScript only
npm run lint          # Biome check
npm run lint:fix      # Biome auto-fix
npm test              # Vitest
npm run build         # to dist/
npm run db:generate   # generate migration from schema changes
npm run db:migrate    # apply migrations
\`\`\`

## License

Take-home assessment artifact; not licensed for production.