# Decisions Log

Every spec-silent decision with rationale, alternatives considered, and source. Read this before implementing anything not directly specified.

---

## D1. Rollback semantics: Story 1 (spec-literal)

**Question:** How do we handle bet→rollback→win across separate requests with the same game_id (cross-round exploit)?

**Decision:** Spec-literal per-action rollback only. We do NOT prevent cross-round exploit.

**Rationale:**
- Spec defines per-action rollback (§2.1); cross-round behavior is unspecified
- This is the wallet/provider trust boundary in real casino aggregators (Hub88, EveryMatrix, SoftSwiss precedent)
- Production fix is wallet-level reconciliation, not per-request enforcement

**Alternatives rejected:**
- Story Y/Z/Z+/Z++: cross-round state machines — over-engineering for take-home; assumes responsibilities outside aggregator scope

**Required documentation:**
1. README "Assumptions" section explicitly names the gap
2. Failing test demonstrates gap as documented behavior (intentional)
3. README "Limitations" sketches production fix

---

## D2. Unknown user → reject code 103

**Decision:** (user_id, currency) not found → HTTP 4xx body `{ code: 103, message: "Account not found" }`.

**Rationale:** Industry standard — PAM registers players; aggregator never auto-creates. Auto-create would be a security hole (any caller could provision accounts via the bet endpoint).

---

## D3. Composite key (user_id, currency)

**Decision:** accounts table PRIMARY KEY is (user_id, currency).

**Rationale:** Spec example shows `user_id: "8|USDT|USD"` and `currency: "USD"` as separate fields. Players may hold multiple currencies. `user_id` treated as opaque string — the pipe metadata is not parsed.

---

## D4. POST for RTP endpoints

**Decision:** `/reports/rtp/users` and `/reports/rtp/casino` are POST.

**Rationale:** Spec §3 defines HMAC over the request body. GET would have no body, forcing HMAC over URL/headers — diverges from spec pattern. POST keeps HMAC verification uniform across all authenticated endpoints. RTP filters (time range, currency) naturally live in body.

---

## D5. Error codes

| Code | Constant | Meaning |
|---|---|---|
| 100 | INSUFFICIENT_FUNDS | Player has not enough funds |
| 103 | ACCOUNT_NOT_FOUND | (user_id, currency) not registered |
| 200 | IDEMPOTENCY_CONFLICT | Same action_id, different payload |
| 201 | ROLLBACK_OF_ROLLBACK | Cannot roll back a rollback |
| 202 | ORIGINAL_NOT_ROLLBACKABLE | Already rolled back, noop'd by pre-rollback, or cross-account |

Domain errors → HTTP 4xx with body `{ code, message }`. Transport/validation → HTTP 400. Auth → HTTP 403 empty body.

---

## D6. T8 — rounds counting rule

**Decision:** `rounds = COUNT(DISTINCT game_id) WHERE EXISTS (≥1 action with action_type='bet' AND status='applied' AND created_at IN window)`.

**Rationale:** Three invariants force this:
1. Math consistency with total_bet: `total_bet / rounds = avg_bet/round` must be meaningful — counting rolled-back-only rounds breaks the ratio
2. RTP semantic: return per round of actual play; reversed plays didn't happen for accounting
3. Avoids divide-by-zero (rolled-back-only bet with applied win would give infinite RTP)

Rolled-back-only rounds remain traceable via `rolled_back_bet_total` and `rolled_back_win_total`. Nothing lost.

---

## D7. Idempotency scope = global UUID action_id

**Decision:** action_id unique globally. Same action_id with different (user_id, currency, payload) → reject code 200.

**Rationale:** UUIDs collide globally is standard assumption. Trusting providers to use unique UUIDs is industry pattern.

---

## D8. Cache rejected action_ids (Stripe pattern)

**Decision:** Replays of REJECTED action_ids return the same rejection (not re-evaluated).

**Rationale:** Spec mandates caching for accepted actions, silent on rejected. Stripe API pattern: replay of any seen idempotency key returns original result regardless of success. Avoids non-deterministic behavior if business state changes between attempts.

---

## D9. Pre-rollback storage = forever, no TTL

**Decision:** Pending pre-rollbacks live in actions table with status `pre_rollback_pending` indefinitely.

**Rationale:** Spec silent. Storage cheap. Deleting could create inconsistency if delayed original arrives. Production might add TTL with explicit nullification — out of scope.

---

## D10. Single global HMAC secret

**Decision:** One `HMAC_SECRET` env var for the whole service.

**Rationale:** Spec uses singular "secret." Multi-tenancy = production extension.

---

## D11. Non-negative balance globally

**Decision:** Any action that would drive balance negative is rejected — bets AND win-rollbacks.

**Rationale:** Spec rule line "balance cannot go negative" applies broadly. Stricter than literal-narrow reading; covers win-rollback edge cases.

---

## D12. Atomicity = one Postgres transaction per request

**Decision:** Each request's batch processed in single Postgres transaction, READ COMMITTED isolation, with `SELECT ... FOR UPDATE` on the account row.

**Rationale:** Spec §2.1: "actions in a single request are processed atomically." Per-account row lock makes READ COMMITTED sufficient — no need for SERIALIZABLE.

---

## D13. Money type = BIGINT / BigInt

**Decision:** Postgres BIGINT columns; Drizzle `bigint({ mode: 'bigint' })`; BigInt in TS; custom JSON serializer at response boundary.

**Rationale:** JS `number` loses precision above 2^53. BigInt safe. SQL SUM avoids json_agg precision loss bug.

---

## D14. Action status enum

`applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

- **applied**: persisted, balance changed
- **rejected**: persisted as record, no balance change
- **rolled_back**: was applied, then a rollback nullified it
- **pre_rollback_pending**: rollback arrived before original; waiting
- **noop_matched_pre_rollback**: original arrived, matched pending pre-rollback; never applied

---

## D15. Dockerfile + docker-compose app section deferred to phase C

**Decision:** Phase A runs Postgres in Docker, app locally via `npm run dev`. Dockerfile and `app:` service added in phase C once final runtime shape is known.

**Rationale:** Production discipline — don't bake infra config before knowing what it serves.

---

## D16. Scenario K = spec typo

**Decision:** Spec lists A–K, only defines A–J. Ship A–J. Flagged in README under "Spec gaps observed."

---

## D17. HMAC inside addContentTypeParser

**Decision:** HMAC verification inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`, BEFORE JSON.parse. Never via `onRequest` or `preValidation` hooks.

**Rationale:**
- HMAC over raw bytes — must access them before JSON.parse loses whitespace
- onRequest runs before body read — bytes unavailable
- preValidation runs after parse — raw bytes lost
- contentTypeParser is the only place with raw bytes AND ability to short-circuit before parse

---

## D18. Test coverage strategy

**Decision:** Property-based (fast-check) + adversarial matrix, ~60 named tests. Mutation testing (Stryker) DROPPED.

**Rationale for drop:** User unfamiliar with Stryker; risk of misconfiguration → false confidence; not spec-required. Listed in README "Production roadmap."

---

## D19. Performance targets

- p50 < 20ms (process)
- p99 < 100ms (process)
- ≥ 3000 req/s single instance
- p99 < 200ms (RTP)
- 1M rounds × 1K users seeding < 5min

Methodology: autocannon, 30s warmup + 60s measure, 100 connections.

Industry "OK" ceiling is 500ms; we target 5× under.