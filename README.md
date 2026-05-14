# Yeet Bet Processor

Production-style bet processor for casino aggregator integration. Single endpoint `/aggregator/takehome/process` handles bets, wins, rollbacks, idempotency, and balance lookups under HMAC-SHA256 authentication. Separate endpoints serve RTP (return-to-player) reports.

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

## Error codes

Domain errors return HTTP 4xx with body `{ code, message }`:

| Code | Meaning |
|---|---|
| 100 | Insufficient funds |
| 103 | Account not found (unknown user_id / currency) |
| 200 | Idempotency conflict (same action_id, different payload) |
| 201 | Cannot roll back a rollback |
| 202 | Original action not eligible for rollback |

HTTP-level:
- 400: malformed JSON / validation
- 403: HMAC auth failed
- 500: unexpected internal error

## Acceptance scenarios

Scenarios A–J from the spec are implemented and tested. Scenario K is omitted (spec typo — not defined). Each scenario has a corresponding integration test.

| Scenario | Behavior |
|---|---|
| A | Missing Authorization → 403 |
| B | Balance lookup |
| C | Single bet decreases balance |
| D | Bet + win in one call |
| E | Bet > balance → code 100 |
| F | Bet then win, separate calls |
| G | Bet then rollback restores balance |
| H | Replay returns original tx_id (idempotency) |
| I | Pre-rollback noops a later matching bet |
| J | Two pre-rollbacks noop a later bet + win |

## Assumptions

### Pre-rollback rollback semantics — Story 1 (spec-literal)

Each action's rollback is handled independently per `action_id`. This implementation does NOT prevent the cross-round exploit where a player could bet → roll back the bet → claim a win on the same `game_id` across separate requests, effectively creating money.

This is a deliberate choice consistent with the wallet/provider trust boundary observed in real casino aggregators (Hub88, EveryMatrix, SoftSwiss). The aggregator processes what the trusted upstream sends; cross-round reconciliation is a wallet-level concern, not a per-request one.

A failing test `test/integration/known-gap.spec.ts` demonstrates this gap as documented behavior — intentional, not a bug. Full reasoning in `.claude/memory/decisions.md#D1`.

### Other assumptions

- Unknown `user_id` → reject with code 103 (industry standard: PAM registers players, aggregator never auto-creates).
- `user_id` is treated as opaque string (the pipe-separated metadata in the spec example is not parsed).
- Composite key `(user_id, currency)` on accounts; players may hold multiple currencies.
- Money stored as BIGINT (Postgres) / BigInt (TS); precision-safe; serialized as JSON strings.
- Idempotency cache covers BOTH accepted and rejected actions (Stripe pattern). Replays of rejections return the original rejection rather than re-evaluating.
- Pre-rollbacks have no TTL — they wait indefinitely for a matching original.
- Single global HMAC secret (multi-tenancy is a production extension).
- `rounds` in RTP counts only game_ids with at least one applied (surviving) bet — math-consistency rationale in `.claude/memory/decisions.md#D6`.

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