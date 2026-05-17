# Decisions Log

Every spec-silent decision with rationale, alternatives, and amendment markers. Append-only: a D entry records the decision as it was made; later understanding is added as a marked amendment, never a silent rewrite. Read this before implementing anything not directly specified.

---

## D1. Rollback semantics: Story 1 (spec-literal)

**Decision:** Spec-literal per-action rollback only. We do NOT prevent the cross-round exploit (bet→rollback→win across separate requests, same game_id).

**Rationale:** Spec defines per-action rollback (§2.1); cross-round behavior is unspecified. This is the wallet/provider trust boundary in real casino aggregators (Hub88, EveryMatrix, SoftSwiss); the production fix is wallet-level reconciliation, not per-request enforcement.

**Alternatives rejected:** cross-round state machines — over-engineering for a take-home; assumes responsibilities outside aggregator scope.

**Required documentation:** README "Assumptions" names the gap; a failing test demonstrates it as intentional; README "Limitations" sketches the production fix.

---

## D2. Unknown user → reject code 103

**Decision:** `(user_id, currency)` not found → HTTP 4xx body `{ code: 103, message: "Account not found" }`.

**Rationale:** Industry standard — PAM registers players; the aggregator never auto-creates. Auto-create would be a security hole (any caller could provision accounts via the bet endpoint).

---

## D3. Composite key (user_id, currency)

**Decision:** `accounts` PRIMARY KEY is `(user_id, currency)`.

**Rationale:** Spec example shows `user_id: "8|USDT|USD"` and `currency: "USD"` as separate fields; players may hold multiple currencies. `user_id` is opaque — the pipe metadata is not parsed.

---

## D4. POST for RTP endpoints

**Decision:** `/reports/rtp/users` and `/reports/rtp/casino` are POST.

**Rationale:** Spec §3 defines HMAC over the request body. GET has no body, forcing HMAC over URL/headers — diverges from the spec pattern. POST keeps HMAC uniform across all authenticated endpoints; RTP filters live naturally in the body.

---

## D5. Error codes

| Code | Constant | Meaning |
|---|---|---|
| 100 | INSUFFICIENT_FUNDS | Player has not enough funds |
| 103 | ACCOUNT_NOT_FOUND | (user_id, currency) not registered |
| 200 | IDEMPOTENCY_CONFLICT | Same action_id, different payload |
| 201 | ROLLBACK_OF_ROLLBACK | Cannot roll back a rollback |
| 202 | ORIGINAL_NOT_ROLLBACKABLE | Already rolled back, noop'd by pre-rollback, or cross-account |

Domain errors → HTTP 4xx body `{ code, message }`. Transport/validation → 400. Auth → 403 empty body. (Grid extended by D33/D34/D35/D44; HTTP mappings amended by D47 — see those entries for the live grid.)

---

## D6. T8 — rounds counting rule

**Decision:** `rounds = COUNT(DISTINCT game_id) WHERE EXISTS (≥1 action with action_type='bet' AND status='applied' AND created_at IN window)`.

**Rationale:** Three invariants force this: (1) `total_bet / rounds` must be meaningful — counting rolled-back-only rounds breaks the ratio; (2) RTP is return per round of actual play — reversed plays didn't happen for accounting; (3) avoids divide-by-zero (rolled-back-only bet with applied win → infinite RTP). Rolled-back-only rounds stay traceable via `rolled_back_bet_total`/`rolled_back_win_total`.

---

## D7. Idempotency scope = global UUID action_id

**Decision:** `action_id` unique globally. Same `action_id` with different `(user_id, currency, payload)` → reject code 200.

**Rationale:** Globally-unique UUIDs is the standard provider-trust assumption.

---

## D8. Cache rejected action_ids (Stripe pattern)

**Decision:** Replays of REJECTED action_ids return the same rejection (not re-evaluated).

**Rationale:** Spec mandates caching for accepted actions, silent on rejected. Stripe pattern: replay of any seen idempotency key returns the original result regardless of success — avoids non-deterministic behavior if business state changes between attempts.

---

## D9. Pre-rollback storage = forever, no TTL

**Decision:** Pending pre-rollbacks live in `actions` with status `pre_rollback_pending` indefinitely.

**Rationale:** Spec silent; storage cheap; deleting could create inconsistency if the original is merely delayed. Production TTL-with-explicit-nullification is out of scope.

---

## D10. Single global HMAC secret

**Decision:** One `HMAC_SECRET` env var for the whole service. **Rationale:** Spec uses singular "secret"; multi-tenancy is a production extension.

---

## D11. Non-negative balance globally

**Decision:** Any action driving balance negative is rejected — bets AND win-rollbacks.

**Rationale:** Spec's "balance cannot go negative" applies broadly; stricter than a literal-narrow reading, covers win-rollback edge cases.

---

## D12. Atomicity = one Postgres transaction per request

**Decision:** Each request's batch in a single Postgres transaction, READ COMMITTED, with `SELECT ... FOR UPDATE` on the account row.

**Rationale:** Spec §2.1: actions in a single request are processed atomically. The per-account row lock makes READ COMMITTED sufficient — no SERIALIZABLE needed.

---

## D13. Money type = BIGINT / BigInt

**Decision:** Postgres BIGINT; Drizzle `bigint({ mode: 'bigint' })`; BigInt in TS; custom JSON serializer at the response boundary.

**Rationale:** JS `number` loses precision above 2^53; BigInt is safe. SQL `SUM` avoids the json_agg precision-loss bug.

---

## D14. Action status enum

`applied | rejected | rolled_back | pre_rollback_pending | noop_matched_pre_rollback`

- **applied** — persisted, balance changed
- **rejected** — persisted as record, no balance change
- **rolled_back** — was applied, then a rollback nullified it
- **pre_rollback_pending** — rollback arrived before original; waiting
- **noop_matched_pre_rollback** — original arrived, matched a pending pre-rollback; never applied

---

## D15. Dockerfile + compose app section deferred until the runtime shape is known

**Decision:** Early on, Postgres runs in Docker and the app runs locally via `npm run dev`. The Dockerfile + `app:` compose service are added once the final runtime shape is known.

**Rationale:** Don't bake infra config before knowing what it serves. (Closed by [[decisions#D41]].)

---

## D16. Scenario K = spec typo

**Decision:** Spec lists A–K but defines only A–J. Ship A–J; flag in README "Spec gaps observed."

---

## D17. HMAC inside addContentTypeParser

**Decision:** HMAC verification inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`, BEFORE `JSON.parse`. Never via `onRequest`/`preValidation`.

**Rationale:** HMAC is over raw bytes — `onRequest` runs before body read (bytes unavailable); `preValidation` runs after parse (raw bytes lost). The contentTypeParser is the only place with raw bytes AND the ability to short-circuit before parse.

---

## D18. Test coverage strategy

> ⚠️ AMENDED: fast-check property tests were not implemented in the original scope; rescheduled to the security work or the benchmark work, whichever first surfaces a property-shaped invariant. The "60 named tests" intent is satisfied by example-based coverage. Not silently dropped — explicitly rescheduled. ([[decisions#D43]] partially closes this via example-locked invariants.)

**Decision:** Property-based (fast-check) + adversarial matrix, ~60 named tests. Mutation testing (Stryker) DROPPED.

**Rationale for drop:** User unfamiliar with Stryker; misconfiguration risk → false confidence; not spec-required. Listed in README "Production roadmap."

---

## D19. Performance targets

- p50 < 20ms (process), p99 < 100ms (process), ≥ 3000 req/s single instance
- p99 < 200ms (RTP)
- 1M rounds × 1K users seeding < 5min

Methodology: autocannon, 30s warmup + 60s measure, 100 connections. Industry "OK" ceiling is 500ms; we target 5× under.

---

## D20. Within-request duplicate action_id

**Decision:** Reject at the route layer (before the service) with `DuplicateActionIdError` — HTTP 422, body `{ code: 200, message: "Duplicate action_id in request" }`.

**Rationale:** `action_id` is the idempotency key ([[decisions#D7]]); intra-request duplicates are the same class as cross-request idempotency conflicts → same code (200) and HTTP status (422).

**Alternative rejected:** Let the DB PK violation propagate — produces 5xx (signals "transient server issue"); the real cause is a client bug deserving a deterministic 4xx. Implemented route-side, not service-side: the service is built for atomic batches of distinct actions.

---

## D21. Multi-action batch failure contract: per-batch atomic (all-or-nothing)

> ⚠️ AMENDED by [[decisions#D38]]: core preserved. "Bets-first funding" survives verbatim as Pass 1; all-or-nothing atomicity and bets-funded-by-pre-batch-balance unchanged. Only the framing changed (a Pass-1 pre-pass to an in-order Pass 2 with a running-balance floor).

**Question:** A request mixes bets and wins; `Σ bets > balance` but the wins net positive. Apply or reject?

**Decision:** Per-batch atomic, **bets-first funding**. Wins do NOT fund bets. `totalBet > currentBalance` → reject the ENTIRE batch (bets AND wins, `status='rejected'`, `error_code=100`, balance unchanged). Otherwise apply all (`status='applied'` + `tx_id`, balance `= currentBalance − totalBet + totalWin`). No half-applied state.

**Rationale:** Spec §2.1 atomic = all-or-nothing for persistence. Bets must be funded by the **current** balance, not by same-envelope settlement credits — allowing wins to fund bets lets a client over-extend by padding the batch with unrelated wins (real aggregators never permit this). Half-applied batches are a reconciliation nightmare upstream. Rejected rows still persist for audit + idempotency ([[decisions#D8]]).

**Worked example:** balance=50, `[bet 100, win 300]` → `totalBet 100 > 50` → REJECTED, both rows `rejected`, balance 50.

**Alternatives rejected:** net-delta funding (opens the over-extension abuse vector); per-action sequential apply with rollback (breaks atomic semantics, ordering-dependent); reject only the offending bet (violates atomicity, complicates idempotency).

---

## D22. Win prerequisites: permissive (no matching bet required)

**Decision:** A win is accepted as a standalone credit. The aggregator does NOT validate "win matches a prior bet."

**Rationale:** Spec §2.1 imposes no "prior bet required" rule; inferring one is over-engineering. Real aggregators trust the upstream provider as source of truth — game-level matching is the provider's responsibility. A "win requires bet" check would partially fix the [[decisions#D1]] cross-round exploit at the cost of breaking legitimate flows (free spins, bonus/promotional credits) — wrong trade-off for a spec-literal build.

**Alternatives rejected:** reject win when no applied bet for `(user_id, currency, game_id)` (breaks bonus flows; not spec-required); defer to the rollback work (would force a backwards-incompatible change later).

---

## D23. Spec arithmetic inconsistencies in scenarios D and F

**Observation:** Spec scenario finals do not balance against the seed `74322001` under the documented operations:

| Scenario | Operations | Math-correct | Spec-stated | Drift |
|---|---|---:|---:|---:|
| D | bet 100 + win 250 (one request) | 74322151 | 74322051 | −100 |
| F | bet 100 then win 700 (two requests) | 74322601 | 74322801 | +200 |

**Decision:** Assert the math-correct value; flag the drift in README "Assumptions."

**Rationale:** The seed and per-action amounts are unambiguous; `final = seed − bet + win` is the only meaningful contract — the stated finals are transcription errors. Asserting the spec values would force intentionally-wrong code (a fudge factor) and make the implementation unreviewable. Tests `acceptance_D__…__math_correct_balance` / `acceptance_F__…__math_correct_balance` carry the rationale inline so it isn't "fixed" later.

---

## D24. Non-JSON content-types rejected globally

**Decision:** A catch-all `addContentTypeParser('*')` rejects every content-type other than `application/json` with HTTP 415, so the HMAC verifier (registered only on application/json) is never bypassed via Fastify's default text/plain parser.

**Rationale:** Defense in depth. Without the catch-all, Fastify's default text/plain parser ingests non-JSON bodies and the schema layer rejects them with 400 — but HMAC never runs. No exploit today (schema rejects all string payloads), but closing the bypass prevents a future regression.

**Implementation:** `src/plugins/hmac.ts` calls `removeAllContentTypeParsers()` first, then the HMAC `application/json` parser, then the `*` rejector. Fastify prefers exact-match over wildcard, so application/json still flows through HMAC. (415 body shape later structured by [[decisions#D35]].)

---

## D25. Rollback semantics: spec-literal mirror

> ⚠️ AMENDED by [[decisions#D38]]: rollback row stores the TARGET's amount (or NULL on pre_rollback_pending) and the ENVELOPE game/game_id/finished — rollback wire shape has neither client amount nor client game_id. State table unchanged.
> ⚠️ IMPLEMENTED — see [[decisions#D40]] for the tx_id revision (pre_rollback_pending rows get a fresh tx_id) and the canonical check order.

**Decision:** A rollback mirrors the target's balance effect, classified per a fixed state table:

| Target | Effect |
|---|---|
| `bet`, `applied` | credit `target.amount`; target `applied → rolled_back`; rollback row `applied` + `tx_id` |
| `win`, `applied` | debit `target.amount`; target `applied → rolled_back`; rollback row `applied` + `tx_id` |
| `action_type='rollback'` (any status) | reject **201** (rollback-of-rollback) |
| target `rejected` / `rolled_back` / `pre_rollback_pending` / `noop_matched_pre_rollback` | reject **202** |
| target not found | persist as `pre_rollback_pending` (see [[decisions#D30]]) |

The balance delta uses the TARGET's amount × sign (`+1` rollback-of-bet, `−1` rollback-of-win). A rollback row is terminal: `applied` or `rejected`, never `rolled_back`.

**Rationale:** Spec §2.2 — rollback reverses a single prior action keyed by `original_action_id`. Mirroring the target's own amount guarantees exact reversal even if the client misstates it (the wallet is source of truth). 201 = structurally impossible to reverse; 202 = original not in a reversible state ([[decisions#D5]]).

**Alternatives rejected:** use the client's stated amount (lets a buggy/malicious provider over/under-credit); allow rollback of a `rejected` original as a no-op success (hides provider bugs; 202 surfaces the contradiction).

---

## D26. Cross-currency / cross-user rollback: strict scope match

> ⚠️ IMPLEMENTED — closed by [[decisions#D40]] (scope check is the first state-machine branch after not-found; generic 202 message, no sub-case oracle).
> ⚠️ AMENDED by [[decisions#D47]] — the residual coarse cross-account `action_id` *existence* signal (never amount/account/state; bounded by single-tenant trust + 122-bit UUID + spec-mandated I/J) is now an explicitly **documented accepted residual** — [[decisions#D47]] §5 + README "Limitations" #11. No code change.

**Decision:** Strict scope match. The target lookup by `action_id` is unqualified (global uniqueness), but after the row is found, `request.user_id === target.userId` AND `request.currency === target.currency` is required. Any mismatch → reject **202** (folded into ORIGINAL_NOT_ROLLBACKABLE).

**Rationale:** A rollback applies a balance delta to the requesting `(user_id, currency)` row (the one locked `FOR UPDATE`). Crediting/debiting account A based on an action belonging to account B corrupts both ledgers and is a concurrency + authorization hole (the request's HMAC + lock are for the requested account).

---

## D27. Rollback in mixed batch: pure-rollback exclusive

> ⚠️ RETIRED by [[decisions#D38]] (Q5 Option E): mixed bet+win+rollback batches are permitted per spec §2.1 example. No route-layer homogeneity guard. Code 203 retired.

**Decision (retired):** A request was EITHER all `rollback` OR all non-rollback; a mixed array → reject at the route layer with `MixedBatchTypeError` (see [[decisions#D33]], code 203 / 400).

**Rationale (at the time):** Rollback funding ([[decisions#D28]]) composed deltas differently from bet/win funding ([[decisions#D21]]); keeping the shapes disjoint made each funding rule provable in isolation. Superseded once [[decisions#D38]] unified the passes (Q5 Option E) — the spec §2.1 example shows mixed batches.

---

## D28. Rollback funding rule: D11-strict, batch-atomic

> ⚠️ ABSORBED by [[decisions#D38]] (Q5 Option E): the rollback-funding rule becomes Pass 2's in-order non-negative running-balance floor. No distinct rollback-funding concept.

**Decision (absorbed):** Pre-apply check over the classified-`applied` rollbacks: `balanceAfter = currentBalance + Σ(rollback-of-bet credits) − Σ(rollback-of-win debits)`; `< 0` → reject the ENTIRE batch code **100** (every rollback row `rejected`/100; targets untouched). 201/202/pre-pending rows don't contribute to the delta.

**Rationale (at the time):** [[decisions#D11]] covers win-rollback debits; mirrors [[decisions#D21]] all-or-nothing atomicity. The "entire batch" wording governs the [[decisions#D28]]×[[decisions#D30]] precedence: a funding-failing batch flattens every rollback row (including pre_pending/201/202 siblings) to `rejected`/100 — net-consistent (those rows moved no balance). Superseded by the [[decisions#D38]] Pass-2 floor.

---

## D29. State transitions: single-direction, terminal rollback rows

> ⚠️ IMPLEMENTED — closed by [[decisions#D40]] (`markRolledBack` is the only transition, guarded `WHERE status='applied'`; in-batch transitions overlaid via `inBatchTargets`).

**Decision:** `applied → rolled_back` is the ONLY transition rollback-apply performs (on the target). Rollback rows are terminal (any rollback targeting one → 201). `rolled_back`/`rejected`/`pre_rollback_pending`/`noop_matched_pre_rollback` are all terminal w.r.t. further rollback (→ 202). No "undo the undo."

**Rationale:** A single-direction terminal-row model keeps audit history append-only in spirit and makes 201/202 unambiguous. Re-rollback is undefined in the spec and would need a counter/stack — out of scope, a known abuse surface.

---

## D30. Non-existent original action: pre-rollback persistence (absorbed into the rollback work)

> ⚠️ AMENDED by [[decisions#D38]]: the `pre_rollback_pending` row's amount is NULL (no client amount); game/game_id/finished from envelope. Matching/noop behavior preserved.
> ⚠️ IMPLEMENTED — see [[decisions#D40]]: both `pre_rollback_pending` and `noop_matched_pre_rollback` rows get a fresh tx_id (Q1); the noop lookup is scope-matched ([[decisions#D26]]-consistent); D30.5 noop-survives-funding-fail confirmed (overflow excepted).

**Decision:**
1. Rollback with unknown `original_action_id` → persist `pre_rollback_pending`, no balance change. (Forever — [[decisions#D9]].)
2. A later `bet`/`win` whose `action_id` equals an existing `pre_rollback_pending` row's `original_action_id` → persists `noop_matched_pre_rollback`, no balance change; the pending row stays `pre_rollback_pending` forever; returns a success-shaped response.
3. A second rollback for a target with a `pre_rollback_pending` row → reject **202**.
4. The bet/win path MUST check for a matching pending pre-rollback BEFORE funding, holding the account `FOR UPDATE` (closes the bet-applies-then-rollback-sees-applied race).
5. **D30.5:** matched-noop rows are non-state-changing and persist as `noop_matched_pre_rollback` regardless of batch funding outcome — a non-event cannot be "rejected for insufficient funds." Only the non-matched contribute to the [[decisions#D21]] funding check.

**Rationale:** Spec scenarios I/J require a pre-rollback to neutralize a later matching bet/win; out-of-order delivery is normal in aggregator integrations. Persisting forever ([[decisions#D9]]) avoids inconsistency on delay.

**Worked example (I):** no prior bet. Req1 `rollback original=B` → `pre_rollback_pending`, balance X. Req2 `bet action_id=B` → `noop_matched_pre_rollback`, balance X. 2 rows, balance never moved.

**Alternatives rejected:** reject unknown-original rollback (breaks I/J); apply-then-immediately-roll-back (two balance moves for a guaranteed net-zero); reject matched-noop when a sibling fails funding (punishes a non-event; contorts the code).

---

## D31. Schema for rollback action: full → 3-field

> ⚠️ REVISED by [[decisions#D38]]: rollback wire schema is `{ action:'rollback', action_id, original_action_id }` — 3 fields only. No client `amount`, no client `game_id`; server uses the target's amount; envelope provides game/game_id/finished.
> ⚠️ IMPLEMENTED — see [[decisions#D40]] (Q9: 3-way `Type.Union`, proven anyOf mechanism, unchanged Ajv config).

**Decision (post-revision):** `RollbackActionSchema = { action: Literal('rollback'), action_id: Uuid, original_action_id: Uuid }`, `additionalProperties:false`. `ActionSchema = Type.Union([Bet, Win, Rollback])`. For an applied target the server uses the target's amount for the delta; for `pre_rollback_pending` rows amount is NULL.

**Rationale:** Symmetry with bet/win wire shape; `original_action_id` is the new required key. The original "full lenient" schema (with client `amount`/`game_id`) is void post-[[decisions#D38]] — the corrected spec §2.1 rollback shape carries neither.

---

## D32. Three-way action union under Ajv strict

**Decision:** Keep the existing `Type.Union([...])` pattern, add the third branch. TypeBox `Type.Union` → JSON-Schema `anyOf`; the three branches are disjoint by their `action` literal, each `additionalProperties:false`, so a valid rollback matches exactly one branch and any extra/unknown field fails all three → Ajv 400. No `discriminator`/`oneOf` change; the project Ajv config (`removeAdditional:false, coerceTypes:false`) is unchanged.

**Rationale:** The 2-way union already proves the mechanism under this exact config; a 3-way `anyOf` is mechanically identical with one more disjoint member. An Ajv `discriminator` would add a keyword dependency for no behavioral gain.

---

## D33. Error code 203 for mixed-batch-type rejection

> ⚠️ RETIRED by [[decisions#D38]] (Q5 Option E): code 203 `MIXED_BATCH_TYPES` removed from `ErrorCode`, `httpStatusForCode`, and the D5 grid. Mixed batches are permitted per spec §2.1.

**Decision (retired):** Domain code **203** `MIXED_BATCH_TYPES` → HTTP **400**, body `{ code: 203, message: "Cannot mix rollback with bet/win in one request" }`, a `DomainError` subclass (consistent `{code,message}`, not a raw `Error` with the Fastify-default envelope — the envelope-leak class, [[bugs#BUG-6]]).

**Rationale (at the time):** A client-shape error → 400. Adding it to the `ErrorCode` frozen object forced a compile-time `httpStatusForCode` mapping ([[bugs#BUG-4]] never guard). Retired with [[decisions#D27]].

---

## D34. Sum-overflow as a structured domain error

**Decision:** New domain error `AmountSumOverflowError`, code **204**, HTTP **400**, body `{"code":204,"message":"Sum of action amounts exceeds MAX_SAFE_INTEGER"}` (message later broadened by [[decisions#D39]]). Routes through the consolidated handler like every other domain error.

**Rationale:** Envelope consistency. The pre-existing route guard threw a raw `Error & { statusCode: 400 }` → Fastify-default envelope, the envelope-leak class ([[bugs#BUG-7]]/[[bugs#BUG-6]]) — tolerable until a sibling `DomainError` (203, also 400) made the divergence visible. Closing it removes an undocumented exit shape.

**Note:** `bet.spec.ts → bet_amount_exceeds_max_safe_integer_returns_400` is NOT a 204 case — a single 20-digit amount is rejected by Ajv's per-action `maximum` bound (Fastify validation 400) before the route sum-guard; only a multi-amount SUM exceeding MAX_SAFE reaches `AmountSumOverflowError`.

---

## D35. 415 response shape: structured domain error

**Decision:** New domain error `UnsupportedMediaTypeError`, code **205**, HTTP **415**, body `{"code":205,"message":"Unsupported Media Type"}`. The [[decisions#D24]] catch-all parser passes it to `done`; it routes through the consolidated handler.

**Rationale:** Same as [[decisions#D34]] — envelope consistency across every error path. Verified: Fastify routes content-type-parser errors through `setErrorHandler` (the same mechanism the 403 empty-body path relies on, [[bugs#BUG-1]]); no handler change beyond mapping the new code.

**Consolidated D5 grid (after the 204/205 codes):** 100→400, 103→404, 200/201/202→422, 203→400, 204→400, 205→415. (103→422 since [[decisions#D47]] §1; 203 retired by [[decisions#D38]].)

---

## D36 (note, not a new code). Invalid-JSON path envelope — KNOWN GAP, deferred

**Observation:** `src/plugins/hmac.ts`'s `application/json` parser emits its "Invalid JSON" failure (good HMAC, malformed body) as a raw `Error & {statusCode:400}` → Fastify-default envelope, same class as the closed [[bugs#BUG-7]].

**Decision:** Not fixed at the time — scope deliberately locked the new codes to 204/205 ([[decisions#D34]]/[[decisions#D35]]); converting this HMAC-contract path needs its own code + decision and changes a body shape asserted by `auth.spec.ts → sig_check_runs_before_json_parse__good_sig_with_malformed_json_returns_400`. Tracked as [[bugs#BUG-9]]; the 403 empty-body path stays a deliberate spec exception. (Closed by [[decisions#D47]] §2 — the one-pass normalization.)

---

## D37. RTP query scale strategy — deferred

> ⚠️ CLOSED by [[decisions#D44]] (Option A direct aggregate + `actions_rtp_idx`; partitioning/rollup → the benchmark escalation gate, which fired → [[decisions#D46]]).

**Decision:** Schema stays denormalized — no `rounds` table (Q2 Option B). The scale strategy is designed alongside the RTP contracts and validated by the benchmark. NOT a blocker for the bet/win/rollback work — the [[decisions#D6]] query is *correct* under Option B today, merely not yet scale-tuned.

**Rationale:** Avoid premature optimization. The exact access pattern is only known once the RTP contracts exist; the partitioning-vs-rollup trade-off depends on real benchmark numbers. Recorded so scale reads as consciously scheduled, not missed.

---

## D38. Wire-shape correction — supersedes parts of D21/D25/D27/D28/D30/D31/D33

**Context:** An early implementation was built against a paraphrased wire shape and reset. This entry corrects to the spec §2.1 shape: `game`/`game_id`/`finished` move to the **request envelope** (not per-action) and `rollback` becomes a 3-field action. It records the deltas; unrevised decisions stand.

**Locked deltas:**
- **D21 — AMENDED (core preserved).** "Bets-first funding" survives verbatim as **Pass 1** (`Σ amount` over `NEW ∧ action='bet'` vs `preBatchBalance`; `>` ⇒ whole batch `rejected`/100). Wins/rollback credits never raise Pass 1. All-or-nothing unchanged; only the framing (Pass 1 → in-order Pass 2, Q5 Option E).
- **D25 — persistence clause AMENDED.** Delta still mirrors the target's amount; persist target's amount (or NULL when pre-pending) + the **envelope** game/game_id/finished.
- **D27 — RETIRED.** Mixed bet+win+rollback batches permitted. No homogeneity guard.
- **D28 — ABSORBED.** Becomes **Pass 2**'s in-order non-negative running-balance floor.
- **D30 — persistence clause AMENDED.** `pre_rollback_pending` amount = NULL; game/game_id/finished from envelope.
- **D31 — REVISED.** Rollback wire schema = 3 fields only.
- **D33 / code 203 — RETIRED.** Removed from `ErrorCode`, `httpStatusForCode`, D5 grid.

**New:**
- **Q2 = denormalize** `game`(text)/`game_id`(text, opaque — NOT uuid)/`finished` onto `actions` rows.
- **Q3 = single `actions` table, `amount` nullable.** `CHECK (action_type='rollback' OR amount IS NOT NULL)` + `CHECK (action_type!='rollback' OR original_action_id IS NOT NULL)`.
- **Q4 = in-tx pre-check classifier** (`NEW | REPLAY(echo verbatim) | PAYLOAD_MISMATCH`) + cross-account `23505`/`actions_pkey` catch → `IdempotencyConflictError` (200 / 422). Payload-identity = `(user_id, currency, action_type, amount, original_action_id)`; envelope fields excluded. [[decisions#D20]] within-request dedupe stays route-level. Idempotency ships with bet processing (scenario H is a bet replay); no separate replay phase needed.
- **Q5 = Option E** — Pass 1 then Pass 2 (in request order, atomic, non-negative running floor). Replays contribute 0 to both.
- **Envelope (C4):** PAYLOAD_MISMATCH/23505 → 422 `{code:200}`; Pass fail → 4xx `{code:100}` no transactions; pass + ≥1 NEW applied or ≥1 REPLAY non-rejected → 200 `{game_id,transactions,balance}`; all-REPLAY all-rejected → cached rejection.

**Work sequence:** envelope + bet + cross-request idempotency → win → rollback + pre-rollback + in-batch resolution → Docker → security → RTP ([[decisions#D37]]) → runner + benchmark.

---

## D39. Win action, balance-range guard, and `finished` optionality

**Win action.** `ActionSchema` widened to `Type.Union([Bet, Win])`. Win wire shape mirrors bet (`{action:'win', action_id, amount}`). Pass 1 reduce discriminates: only NEW **bets** raise the funding gate; wins contribute 0 ([[decisions#D21]]-amended anti-abuse — a settlement credit never extends wager capacity). Pass 2: bet `−amount`, win `+amount`, REPLAY 0; the non-negative floor only trips on a bet. [[decisions#D22]] stands. The rollback work must generalize the classifier's `originalActionId === null` once rollback lands.

**Sum-overflow + balance-range guard.** Route-layer per-type sum guard (`totalBet`/`totalWin` separate, `> MAX_SAFE` → `AmountSumOverflowError` code 204; message broadened to "Sum or resulting balance exceeds MAX_SAFE_INTEGER"). The **resulting-balance** guard is implemented **service-side, pre-write**, NOT a route post-success check.

> Implementation correction (load-bearing): `processActions` commits its tx before returning, so a route post-success 204 would persist an out-of-range balance + action row, poisoning the account (every later balance lookup throws `RangeError` in the BigInt serializer → 500). The brainstorm's E4 test mandates "no rows inserted" — impossible with a post-success check. Mechanism: a `balance_overflow` `TxResult` kind; the service returns it when `running > MAX_SAFE` *before* any write; the route maps it to 204. One discriminated-union member, no new error code, no D5-grid change. Correctness (never poison an account) outranks surface-minimalism.

**`finished` optionality (revises [[decisions#D38]] Open Item #2).** Spec scenarios D/F-req1/G-req1/H omit `finished`; an earlier version wrongly required it. `ProcessEnvelope.finished` → `Type.Optional`; persisted `null` when absent. **No semantic gating** — `finished` is audit metadata (a provider hint), NOT state; gating on it would break legitimate late-settlement/adjustment/rollback flows ("a HINT, not a STATE"). Scope-verified: only `finished` is ever omitted; `game`/`game_id` are always present when `actions` are.

**Behavioral changes (deliberate):** `envelope_missing_finished_when_actions_present` 400 → inverted to `..._is_legal` 200; `batch_sum_overflows…code_204` message updated.

---

## D40. Rollback action + pre-rollback + in-batch (G1) resolution

Closes the rollback decision set. **All spec scenarios A–J ship.** Load-bearing revisions to the earlier reference design:

- **Q1 — tx_id for `pre_rollback_pending` and `noop_matched_pre_rollback`.** Both get a **fresh UUID at insert** (`applyTx:true`) — REVISED from the earlier "tx_id=null". Spec I/J show non-null `tx_id`s on the wire; the classifier echoes the stored `tx_id` on replay, so without insert-time assignment a replay returns a non-deterministic `tx_id` ([[decisions#D7]] violation). Only `rejected` rows (100/201/202) have `tx_id=null` ([[decisions#D8]]). Service-guaranteed invariant, not a CHECK ([[bugs#BUG-8]] discipline).
- **Q2 — state machine canonical order.** not-found → scope-mismatch(202) → target.type=rollback(201) → target.status≠applied(202) → apply (bet→`+target.amount`, win→`−target.amount`). Order prevents a cross-account state-enumeration oracle ([[decisions#D26]]). Runs ONLY for NEW verdicts.
- **Q3 — pre-rollback noop lookup scope-matched (OPEN-1).** `findPendingPreRollbacksForActionIds` filters `originalActionId ∈ ids AND userId = envelope.userId AND currency = envelope.currency`. [[decisions#D26]]-consistent — a stray pre-rollback in account B must not suppress a legitimate bet in A. Test `C3_pre_rollback_cross_scope_does_not_noop_foreign_bet`.
- **Q4 — rollback classification fuses into the Pass 2 walk (OPEN-2); single widened SELECT (OPEN-4).** bet/win classification stays a pre-pass; rollback target-resolution + state machine move INTO the in-request-order walk (in-batch sibling resolution is order-dependent). `inBatchTargets` (action_id → effective `{type,amount,scope,status}`; a NEW bet/win registers `applied`; an applied rollback overlays its target as `rolled_back`) + `inBatchPendingClaims`. One widened `findActionsByIds` SELECT (incoming ids ∪ rollback original ids) + one batched scope-filtered `findPendingPreRollbacksForActionIds`. +1 SELECT vs the bet/win path, batched.
- **Q5b — anti-abuse (load-bearing).** Pass 1 = Σ over NEW **applied bets** only; rollback credits/debits and matched-noop bets NEVER raise the gate (extends the [[decisions#D21]]-amended invariant to rollback). Pass 2: a rollback-of-win debit can trip the floor, a credit cannot.
- **Q6 — `baseInsert` generalized.** rollback rows: applied → target's amount; pre_pending/rejected → amount NULL; `original_action_id` always set (CHECK `chk_rollback_has_original_action_id`).
- **Q7 — codes 201/202 → HTTP 422.** `RollbackOfRollbackError` (201); `OriginalNotRollbackableError` (202, single GENERIC message for ALL sub-cases — no oracle). D5 grid: 100→400, 103→404, 200/201/202→422, 204→400, 205→415.
- **Q8 — extended C4 envelope + partial-success signal (OPEN-3).** Precedence: classifier-mismatch/23505 (422/200) ▸ Pass fail (flatten NEW → rejected/100) ▸ `balance_overflow` (400/204, nothing persisted) ▸ {partial-success/success → 200 | all-NEW-rejected-201/202 → 422 with the first rejected code | all-REPLAY all-rejected → cached rejection}. `partial_success` ≡ `success` on the wire; a rejected row is `{action_id, tx_id:null}`, and per Q1 every non-rejected row has a non-null `tx_id`, so `tx_id:null` uniquely signals "rejected" (spec §2.1 has no `status` field — documented design call).
- **D30.5 vs Q8 (reconciled).** Funding/floor failure flattens every NEW verdict to `rejected`/100 **except** matched-noop rows (persist `noop_matched_pre_rollback`). The ONLY exception to D30.5 "survives" is `balance_overflow` (204), a pre-write guard that persists nothing.
- **Q10 — classifier identity tuple is action-type-discriminated.** rollback identity = `(userId, currency, actionType='rollback', originalActionId)` — amount EXCLUDED (server-derived). Fixes the earlier line `stored.amount === a.amount && stored.originalActionId === null` (breaks for rollback two ways).

**Spec-literal addendum ([[decisions#D16]]/[[decisions#D23]]-class):** the spec PDF's G-Response-2 and J-Request-1 2nd-rollback `action_id`s are malformed-UUID transcription artifacts; acceptance tests use the well-formed request UUIDs and assert `tx_id` by UUID regex (server-random).

**Alternatives rejected:** ephemeral on-response tx_id (breaks D7 replay determinism); pure-pre-pass rollback classification (cannot resolve in-batch siblings in request order); per-sub-case 202 messages (cross-account state oracle); a CHECK constraint for tx_id-by-status (service-guaranteed, [[bugs#BUG-8]] discipline); new code 206 BALANCE_RANGE_OVERFLOW (surface-minimalism — client remediation identical to 204); route-level post-success balance check (poisons the account — see [[decisions#D39]]).

**Decisions touched:** [[decisions#D25]], [[decisions#D26]], [[decisions#D29]], [[decisions#D30]], [[decisions#D31]] (banners reference D40 for the tx_id revision and the scope-match refinement).

---

## D41. Docker + seed tooling

Closes [[decisions#D15]]. Reviewer-runnable infra: `docker compose up` brings up DB + one-shot migration + API; `npm run seed` creates bulk accounts. No action-processing code touched.

**Pre-flight findings (code-verified, load-bearing):**
- **F1 — Alpine is provably safe.** Every prod dependency is pure JS (`@sinclair/typebox`, `drizzle-orm`, `fastify`, `fastify-plugin`, `pg` [pure-JS, `pg-native` NOT installed], `pino`). Musl risk applies only to dev tooling (esbuild via tsx/drizzle-kit, biome — prebuilt musl binaries, dev-only). ⇒ `node:22-alpine` carries zero runtime musl risk.
- **F2 — `dotenv` was a devDependency but `src/config.ts:1` imports `dotenv/config` unconditionally.** Any `--omit=dev` image would crash on boot. **Fixed:** `dotenv` moved devDependencies → dependencies. A dependency-section correctness fix uncovered by the brainstorm (the full-deps image wouldn't have hit it).
- **F3 — `scripts/` is excluded from the build.** `tsc` compiles only `src/`; seed/migrate-test run via `tsx` (devDep), `db:migrate` via `drizzle-kit` (devDep). A prod-deps-only image cannot run seed or migrate — the central tension driving the full-deps-image selection (the reviewer also runs tests/runner/benchmark, all devDep-bound).
- **F4 — port topology.** Dev `db` host **5433**→5432 (named volume `pgdata`); test `db_test` host **5434**→5432 (tmpfs). Host-vs-container `DATABASE_URL` split is deliberate: host shell uses `localhost:5433`; app/migrate *containers* get `db:5432` from compose `environment:` and never read it from `.env`.

**Locked decisions:**
- **Q1 — base image `node:22-alpine`** (F1). distroless rejected (no shell — reviewer debugs); slim unnecessary given F1.
- **Q2 — single-stage, full-deps image.** `npm ci` (incl. devDeps) → `npm run build` → `CMD node dist/server.js`. The same image serves API (prod deps), migrate (`drizzle-kit`), seed (`tsx`). `NODE_ENV=production` set **after** `npm ci`/build (else `npm ci` strips tsc/tsx/drizzle-kit). A multi-stage prod-minimal image is documented in README "Production roadmap", not built (exceeds the minimal-change scope; the reviewer needs devDeps regardless).
- **Q3 — one-shot `migrate` compose service.** `command: npm run db:migrate`, `depends_on: db service_healthy`, `restart:"no"`. `app` waits on `migrate condition: service_completed_successfully`. Non-zero migrate exit keeps `app` from starting — fail loud. Rejected: migrate-in-entrypoint (couples concerns); manual step (reviewer must remember); raw `psql -f` (bypasses the drizzle journal).
- **Q4 — healthcheck via Node global `fetch`** (no curl/wget in alpine), `--interval=10s --timeout=3s --retries=5 --start-period=10s`. `/health` is unauthenticated + DB-free, so the probe is independent of DB readiness. Defined in the Dockerfile.
- **Q5 — seed defaults.** `SEED_USERS` (default **10 000**) accounts `seed-user-{i}` USD, `SEED_BALANCE` (default **1 000 000**); acceptance account `8|USDT|USD`/`USD`/`74322001` always upserted first. Idempotent (`ON CONFLICT DO NOTHING`); `--fresh` `TRUNCATE`s first. Chunked 1000/stmt in one tx. Fixed balance ⇒ deterministic, no RNG (≠ the [[decisions#D19]] runner seeding).
- **Q6 — compose surface:** `db` (5433, `pgdata`), `db_test` (5434, tmpfs), `migrate` (new one-shot), `app` (new). App `DATABASE_URL=postgres://yeet:yeet@db:5432/yeet` (literal, never `${}` — host `.env` cannot leak in). `HMAC_SECRET=${HMAC_SECRET:-test}` (= spec §3 example ⇒ zero-config startup; it is the entire trust boundary [[decisions#D10]] — override for any non-trivial deployment).
- **Q7 — tests local-only.** `npm test` runs on the host against the compose-managed `db_test`; no `test` compose service. The `migrate` service migrates only dev `db`; the test DB via `npm run db:migrate:test` (host).
- **Q8 — `.env.example`** committed with the host-vs-container `DATABASE_URL` note + the full var table. **Authored/committed manually by the user** — Claude Code is permission-blocked from the `.env*` glob.

**Spec-silent note ([[decisions#D16]]/[[decisions#D23]]-class):** the first `up` migrate failed `42710 "type already exists"` against a stale older `pgdata` volume — not a defect; the reviewer's real first run is a clean volume, proven by the `down -v && up` gate.

---

## D42. `actions` array upper bound (maxItems:100)

**Decision:** `Type.Array(ActionSchema, { minItems: 1, maxItems: 100 })`. An over-cap array fails Ajv → standard validation HTTP 400 (no new error code). `minItems:1` unchanged (empty `actions` stays a client error, not a balance lookup — [[decisions#D38]]).

**Rationale:** A round's batch is realistically 1–10 actions; 100 is generous burst headroom while bounding worst-case single-transaction size and `FOR UPDATE` hold ([[decisions#D12]]). A schema bound (vs a route count check) keeps the limit declarative and impossible to bypass.

> ⚠️ Body-limit interaction — CORRECTED (re-stated [[decisions#D43]] sub-decision 9). An earlier draft claimed the schema cap trips *before* the 413 body-limit guard — that is **body-size-dependent, not absolute**. Fastify enforces `bodyLimit` during the raw-body read, before parser/HMAC/schema. At the production limit (`REQUEST_BODY_LIMIT_BYTES` default 65536): small actions hit the **schema** `maxItems:100` first (400); a large batch (~840+ typical actions) breaches 65536 first → Fastify-default **413**. `maxItems:100` remains load-bearing as *declarative defense-in-depth* — it caps single-tx size / `FOR UPDATE` hold even for many-tiny-actions payloads under the body limit (the bypass a body limit alone cannot close). The 413 envelope inconsistency is the envelope-leak class ([[bugs#BUG-9]], closed by [[decisions#D47]] §2).

**Alternatives rejected:** no bound (unbounded tx / lock-hold); a route-layer count guard with a new code (duplicates Ajv); a much larger cap (no real benefit, widens worst-case hold).

**Implementation:** one-keyword schema change. `validation.spec.ts → validation_actions_max_items` (under Fastify's 1 MB default: 100 ok, 101/1000 → 400); `limits.spec.ts → production_body_limit_boundary` (bodyLimit:65536: 1000 → 413, 101 → 400).

---

## D43. Comprehensive audit cycle

**Context.** Before the RTP work the codebase went through four read-only audit passes + four fix passes + one cleanup. The first audit (schema/models/money) → 1 CRITICAL (uppercase-hex UUID → 500). The second (service/concurrency) → 1 HIGH (defensive throws inside the tx). The third (negative paths) → 2 HIGH + 10 MEDIUM incl. the **one real service defect** (in-batch rollback-of-sibling-rollback). The fourth (HMAC/validation/error-handling) → 0 CRITICAL/0 HIGH/2 MEDIUM/6 LOW/5 NIT. ~30 items closed. Everything but sub-decision 6 was hardening, observability, or doc accuracy. **Partially closes [[decisions#D18]]** (example-locked invariants; fast-check still deferred).

**Load-bearing sub-decisions.**
1. **UUID case-insensitivity normalized at the wire boundary.** `.toLowerCase()` `action_id`/`original_action_id` at the single route ingest chokepoint, NOT by tightening the `Uuid` regex (RFC 4122 §3 forbids rejecting uppercase). Closes the 500 and a *silent* face (mixed-case `original_action_id` misclassified its target as `pre_rollback_pending`). [[bugs#BUG-10]].
2. **`pg.Pool` error handler is mandatory.** Spec "never-ending" ⇒ an idle-client error on PG failover/restart/idle-TCP-reset must not crash the process. `pool.on('error')` logs and lets the pool reap/replace — never `process.exit`, never rethrow. (`console.error` here is the documented Pino-only exception — `makeDb` is shared by the plugin and standalone scripts.)
3. **Pool latency guards.** `connectionTimeoutMillis` + `statement_timeout` bounded (default 5000 ms, env-configurable, validated `≥1`). Bounds pool-exhaustion waits + stuck-query cliffs; [[decisions#D19]] p99.
4. **`schema.ts` is the canonical source for CHECK constraints.** Closed a three-way drift (schema.ts ↔ drizzle snapshot ↔ live DB): `chk_action_amount_when_bet_win`, `chk_rollback_has_original_action_id`, `chk_amount_non_negative` declared in `schema.ts`; the non-negative CHECK shipped as standalone migration `0001_amount_check.sql`.
5. **No throws inside the tx callback except the 23505 race.** Two defensive assertions relocated *outside* the tx via a `TxCommitted` intermediate; a defensive throw aborts the request (→ 500) without rolling back persisted audit/rejection rows ([[decisions#D8]]). [[bugs#BUG-11]].
6. **`classifyRollback` registers an applied rollback in `inBatchTargets` under its own `action_id`.** *The only real service-code defect of the cycle.* ~13 additive lines on the applied-rollback branch → a same-batch rollback-of-a-rollback hits `target.actionType==='rollback'` → **201**, matching cross-request behavior at any chain depth. [[bugs#BUG-12]].
7. **[[decisions#D8]] cached-rejection proven against *changed* state.** The Stripe-pattern test now tops the balance up between the original rejection and the replay and asserts the *same* rejection — locks the invariant where it matters (previously indistinguishable from re-evaluation).
8. **Content-type charset + case support.** `application/json; charset=utf-8` and `Application/JSON` (RFC 9110 §8.3) route to the HMAC parser, NOT the `*` 415 catch-all. Locked by tests so a parser-registration change can't silently 415 every real client (or bypass HMAC).
9. **`maxItems:100` body-limit boundary corrected (re-states [[decisions#D42]]).** Body-size-dependent, not absolute (see the [[decisions#D42]] amendment). Production boundary pinned by `limits.spec.ts → production_body_limit_boundary`.
10. **Unexpected-5xx message scrub.** Any non-`DomainError`, non-403 error resolving to `≥500` replies with a generic constant message (Fastify-default *shape* at the time; envelope normalized later by [[decisions#D47]] §2). Real error still logged at error level. An info-leak fix distinct from the deferred envelope-shape normalization. [[bugs#BUG-13]].
11. **Ajv fail-loud parity.** `useDefaults` flipped `true → false`, joining `coerceTypes:false`+`removeAdditional:false`. Grep-confirmed no schema declares a `default`, so inert today; prevents a future `default` masking a missing required field ([[bugs#BUG-3]]).
12. **HMAC digest is lowercase-only — deliberate asymmetry with `action_id`.** `digest('hex')` always emits lowercase; `^[0-9a-f]{64}$` rejects uppercase (fail-closed, 403). Intentionally unlike sub-decision 1 (RFC-4122-mandated case-insensitive receipt) — no standard requires HMAC-digest case-insensitivity. Documented in `lib/hmac.ts`.
13. **Test counts are not pinned in committed docs.** Absolute counts live only in `test-results.txt` (gitignored); README / decisions.md / CLAUDE.md use count-free prose. Eliminates a recurring drift trap — this entry obeys its own rule.
14. **Full Fastify-default-envelope surface enumerated** in patterns.md "Structured-envelope discipline" (schema-validation 400, invalid-JSON 400 [[bugs#BUG-9]], body-limit 413, route-miss 404/405, scrubbed 5xx). One envelope-leak-class item deferred as a single normalization pass (closed by [[decisions#D47]] §2).
15. **Tooling placeholders fail loudly.** The placeholder `runner.ts` stub deleted (recreated for real with the runner work, [[decisions#D45]]); `benchmark.ts` no longer a silent `exit 0` — it `console.error`s a "not yet implemented" message and `exit(1)`.

**Alternatives rejected:** tighten `Uuid` to lowercase-only (RFC 4122 §3 forbids); `amount > 0` as an Ajv refinement instead of a DB CHECK (ledger invariants belong at storage); `pool.on('error')` exiting (contradicts spec "never-ending"); a distinct error code for the 5xx scrub (overkill); pinning absolute test counts (a proven drift trap); a route-level post-success balance check / new code 206 (poisons the account — [[decisions#D39]]/[[decisions#D40]], reaffirmed).

**Commits:** `b3ac0e8` (uuid, pool, CHECKs) · `e040982` (TxCommitted, dead-guard drop) · `347331e` (negative-path coverage + the one real service defect, sub-decision 6) · `0957a2d` (LOW/NIT coverage) · `e4f2bfd` (5xx scrub, body-limit tests, caps, `useDefaults:false`, stub).

---

## D44. RTP report endpoints — design (locks)

**Context.** Spec §2.2 per-user + casino-wide RTP over a window. **Closes [[decisions#D37]]** (Option A direct aggregate + new `actions_rtp_idx`; partitioning/rollup → production roadmap, the benchmark is the escalation gate). Reaffirms [[decisions#D6]] (rounds) + defines the casino variant. Design only — no source changed when this was recorded.

**Load-bearing sub-decisions.**
1. **Endpoints.** `POST /reports/rtp/users`, `POST /reports/rtp/casino`. HMAC inherited from the global parser — zero auth wiring.
2. **Input schemas.** Per-user `{ from, to, currency?, user_ids?, cursor?, limit? }`; casino `{ from, to, currency? }`. `additionalProperties:false`, body-validation only. `from`/`to` regex `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$` (mandatory `T` + explicit offset; naive rejected). `user_ids: Array(UserId, {maxItems:100})` ([[decisions#D42]] parity). `cursor` opaque base64, decoded in try/catch (failure → 400, never 500). `limit: Integer({minimum:1,maximum:100})`, default 50. Dates + filters travel in the body every request (sub-decision 10).
3. **Half-open window `[from, to)`** → `created_at >= $from AND created_at < $to`. Adjacent windows don't double-count boundary rows. Explicit-TZ input ⇒ pure instant compare (DST/leap-second agnostic).
4. **Max range 90 days, config-driven** — new env `RTP_MAX_RANGE_DAYS` (default 90, validated `≥1`). Bounds worst-case cost; tunable.
5. **Time-value validation — single error class.** Checks: `new Date()`+`Number.isNaN`, the strict calendar guard, `from >= to`, range > `RTP_MAX_RANGE_DAYS`. Any failure → `InvalidTimeRangeError` → HTTP 400 `{code:206,message:"Invalid time range"}`. One throw site, one generic message — no sub-case oracle ([[decisions#D5]]/[[decisions#D35]]).

   > Post-implementation correction: the original wording claimed the `NaN` guard alone catches `2026-02-30` — false in V8 (it silently rolls over: `2026-02-30`→Mar 2). An integration test surfaced it; `assertRealCalendarDate` (re-validates the regex-captured y/m/d/time against real calendar limits, leap-year aware) was added in `rtp.service.ts`. The helper runs as the service's first step before any DB I/O (functionally route-equivalent — no query cost on bad input); `validateTimeRange` is service-layer, not literally the route handler.

6. **Output.** Per-user row `{ user_id, currency, rounds, total_bet, total_win, rtp, rolled_back_bet_total, rolled_back_win_total }`; casino = same minus `user_id` (one row per currency). Envelope: per-user `{ items, next_cursor: string|null }`; casino `{ items, next_cursor: null }` (no pagination). Counts/sums are bigint on the wire (serializer → JSON number); `rtp` is float8, 4 dp, or `null` when the denominator is 0.
7. **`rtp` computed in SQL (not the service).**
   ```sql
   ROUND(
     COALESCE(SUM(amount) FILTER (WHERE action_type='win' AND status='applied'), 0)
     / NULLIF(SUM(amount) FILTER (WHERE action_type='bet' AND status='applied'), 0),
   4)::float8 AS rtp
   ```
   `SUM` over `bigint` is `numeric` → exact ratio (no bigint→double loss); `NULLIF` yields the spec `null`-on-zero free.

   > Post-implementation correction: the numerator `COALESCE` was originally omitted here. Without it, applied bets + **zero** applied wins compute `NULL / sum = NULL` → `rtp:null`, but the spec defines `null` only when the **denominator** (applied bets) is zero. `COALESCE(...,0)` makes bets-but-no-wins → `rtp:0.0` (genuine in-window activity, zero return). Added in the implementation; corrected here.

8. **Rounds (reaffirms [[decisions#D6]]/T8).** Per-user `COUNT(DISTINCT game_id) FILTER (bet∧applied)` in-window. Casino `COUNT(DISTINCT (user_id, game_id)) FILTER (bet∧applied)` — reuse-safe (opaque text), equals the sum of per-user rounds by definition.
9. **Rolled-back tracking.** Keys on the **original bet/win row's `created_at`** (`markRolledBack` flips `status` only). `rolled_back_bet_total`/`rolled_back_win_total` = `SUM FILTER (status='rolled_back')`. `action_type='rollback'` rows excluded from both `total_*` and `rolled_back_*` (their type is neither bet nor win); `pre_rollback_pending`/`noop_matched_pre_rollback` excluded (status ∉ {applied, rolled_back}).
10. **Pagination — cursor is POSITION ONLY (supersedes the C3 brainstorm wording).** Keyset on `(user_id, currency)` (the natural GROUP-BY shape, duplicate/skip-safe). Cursor = opaque base64-JSON `{ "u", "c" }`, server-controlled. Predicate `WHERE (user_id, currency) > ($cu,$cc) AND created_at >= $from AND created_at < $to [AND …]`. Sequential next-page only (no skip-to-page-N — incompatible with keyset at scale [[decisions#D19]]). Stripe/GitHub/AWS/GraphQL-Relay convention.
11. **Cross-page consistency.** Consistent within a page, NOT transactional across pages — concurrent writes after the cursor position may surface on N+1. Documented (README + patterns.md). Roadmap: snapshot-isolated pagination.
12. **Error code 206 INVALID_TIME_RANGE → HTTP 400.** New `InvalidTimeRangeError`; the `httpStatusForCode` `never` guard compile-forces the mapping. D5 grid (post-D44): + **206→400** (203 retired).
13. **Index strategy — Option A + new partial index (closes [[decisions#D37]]).** Direct single-pass FILTERed aggregate; no rollup/materialized view:
    ```sql
    CREATE INDEX actions_rtp_idx ON actions (user_id, currency, created_at)
      INCLUDE (action_type, status, amount, game_id)
      WHERE status IN ('applied','rolled_back') AND action_type IN ('bet','win');
    ```
    Leads with the keyset/GROUP-BY tuple (no sort); the partial predicate prunes excluded rows; `INCLUDE` covers the aggregate (cuts heap traffic). `COUNT(DISTINCT game_id)` still needs a per-group hash/sort — the irreducible cost the benchmark gates. The casino query is an inherently full in-window aggregate (no seek path) — a conscious deferral to the benchmark. Escalation if the benchmark misses p99<200ms: `created_at`-range partitioning and/or a `rtp_*_summary` rollup — production roadmap.
14. **File layout (honors the authoritative CLAUDE.md layout).** New: `routes/rtp-users.route.ts`, `routes/rtp-casino.route.ts`, `services/rtp.service.ts`, `schemas/rtp.ts`, `0002_rtp_index.sql`. Extended, no new file: `db/actions.repository.ts` gains `findRtpByUser`+`findRtpCasino` (RTP reads `actions` → one-file-per-table). A `db/rtp.repository.ts` is **rejected** (not in the authoritative layout).
15. **`seedActions` fixture contract.** Explicit `createdAt` per row; all 5 statuses; cross-user/cross-currency in one call; chunked bulk insert; auto UUID `action_id`s; FK-safe; CHECK-satisfying.
16. **Omit absent users.** `user_ids=[X]` with no in-window activity → X omitted (natural `GROUP BY`); no synthesized zero-row.
17. **Currency case-sensitive, never normalized** — parity with `/process`. README: "send currency exactly as stored."
18. **No caching / no idempotency** — RTP endpoints are reads. ETag/`Cache-Control` = production roadmap.

**Alternatives rejected.** inclusive `[from,to]` (double-counts boundary rows); no max-range cap (DoS); plain schema-400 for `from>=to`/over-cap (less precise than a domain code); global `COUNT(DISTINCT game_id)` for casino (under-counts a game_id reused across users); pre-aggregated rollup now (premature — escalation only on benchmark fail); `db/rtp.repository.ts` (violates one-file-per-table); a `response` schema (bypasses `stringifyWithBigInt`); cursor encoding `(from,to,user_id,currency)` (deviates from the position-only industry standard); offset/limit (degrades at depth); `rtp` in the service via `Number()/Number()` (precision loss + two-step null check); synthesized zero-rows (spec-silent; omission is natural SQL); currency `toUpperCase` (drift from `/process`).

**Decisions touched.** [[decisions#D4]]/[[decisions#D6]] (reaffirmed; casino variant) · [[decisions#D5]] (grid +206→400) · [[decisions#D17]]/[[decisions#D24]] (HMAC auto-inherited) · [[decisions#D19]] (the p99<200ms gate the benchmark validates) · [[decisions#D26]] (case-sensitive currency reaffirms cross-scope) · [[decisions#D37]] (**closed**) · [[decisions#D39]] (per-request overflow — orthogonal to the window-SUM limitation) · [[decisions#D42]] (`maxItems` parity) · [[decisions#D43]] (Ajv fail-loud, count-free committed docs — obeyed here).

---

## D45. Game runner + benchmark — design (locks)

**Context.** Spec §5.2 (RTP runner — random rounds, ~95%, ±1%) and §7 (perf + methodology). Locked after a brainstorm + a self-check that hand-verified the payout math, runner concurrency, and benchmark methodology (caught 4 load-bearing gaps, all resolved on the recommended options). Ships as the runner, then the benchmark + bench-seed.

**Load-bearing sub-decisions.**
1. **Runner shape (Q1).** New `scripts/runner.ts`. `npm run runner -- --users N --rounds-per-user N --concurrency N --base-url URL --seed N`. **HTTP transport** via Node-22 global `fetch` (exercises the full stack incl. HMAC; DB-direct rejected). Signs each request with `computeHmacHex` over the exact serialized body bytes (sign-once, send-that-buffer). Defaults 1000×1000 = 1M → ±0.44% global headroom under ±1%.
2. **Convergence model (Q2) — 5-tier slot table.** `win amount = m × bet`.

   | Outcome | p | m | p·m |
   |---|---|---|---|
   | Loss | 0.600 | 0.000 | 0.000 |
   | Small | 0.300 | 1.000 | 0.300 |
   | Medium | 0.070 | 5.000 | 0.350 |
   | Large | 0.025 | 8.000 | 0.200 |
   | Jackpot | 0.005 | 20.000 | 0.100 |
   | **Σ** | **1.000** | | **0.950** |

   `E[m]=0.950`; `σ²=5.650−0.9025=4.7475`; `σ=2.179`; `SE(1M)=0.218%`; `±2σ CI=±0.44%`; `P(outside ±1%)≈4×10⁻⁶` (Berry-Esseen-checked for the jackpot tail). With fixed bet, `RTP = Σmᵢ/N` = the sample mean of `m`, so the simple SE is exact. Round shape: loss = single `bet`; win = `bet`+`win` same request; both `finished:true`, **unique `game_id` per round** ([[decisions#D6]]/[[decisions#D44]] §8); no rollbacks (spec §5.2). NOT the spec-forbidden "always win 95%" — a multi-tier weighted random model. **Coupling note:** the headroom holds *because* the bet is fixed; a future `--random-bet` makes RTP a ratio estimator (delta-method) and invalidates the simple SE. Integer multipliers (`m×100 ∈ {0,100,500,800,2000}`) ⇒ no win-amount rounding drift.
3. **Runner config (Q3).** `--users` (1000), `--rounds-per-user` (1000), `--bet` fixed **100 USD** (not configurable in v1 — keeps the estimator exact), `--concurrency` (default = `DATABASE_POOL_MAX`, 20), `--seed` (default entropy-seeded + **logged for replay**; explicit pins determinism). Rounds serial within a user, bounded-parallel across. Pre-flight balance lookup aborts if any driven user is unseeded; no retries (a correctness harness). Concurrency = pool max prevents connection-acquire waits; exceeding it risks the connection timeout → 500s → skewed RTP. Wall-time ≈ `(rounds × p50)/concurrency` (~4 min @ 5ms/20-way) — documented so a slow run isn't mistaken for a hang.
4. **Runner verification (Q4 + concern 9 — strengthened).** Capture `from` (before first request) / `to` (after last) as `…Z` (satisfies the [[decisions#D44]] regex). Page both RTP endpoints. **Exact invariants + soft band:** FAIL if returned-user-count ≠ driven; FAIL if any `row.rounds ≠ rounds_per_user` (balance never depletes per §2 math → every bet applied → rounds exact); FAIL if `|global_rtp − 0.95| > 0.01`; FAIL if empirical per-user RTP std ∉ `[σ/√n /2, σ/√n ×2]`; FLAG (not fail) users beyond `±3σ_user`. Meets spec §5.2 "verify" beyond a stats dump.
5. **Benchmark shape (Q5 + concern 7).** `scripts/benchmark.ts`, autocannon, [[decisions#D19]] methodology (100 conn, 30s warmup discarded, 60s measure). 5 scenarios: (1) `/process` write; (2) `/process` bet+win; (3) `/process` idempotency replay (separate metric); (4) `/reports/rtp/users` paged; (5) `/reports/rtp/casino`.

   > §5 AMENDMENT (implementation, user-approved). The locked "large pre-signed pool" resolution **rests on a false premise** and **OOM'd**. (1) "autocannon cannot HMAC-sign on the fly" is **false** — its per-request `setupRequest(req)` hook runs in-process. (2) The pre-signed pool exhausts the heap: autocannon builds the *entire* `requests` array's buffers in *every* connection's `RequestIterator` before `setupClient` slices it → 144,612 × 100 conns → V8 OOM (reproduced). (3) Faithfully implemented, warmup and measure would need *separate* pools (else warmup's applied ids replay during measure), doubling memory. **Resolution (sign-on-the-fly):** write scenarios use `requests:[{ setupRequest }]` building a fresh unique body + HMAC per request → O(1) memory, no pool, no calibration, and every request is a guaranteed-unique real write (strictly *better* on the concern-7 goal — warmup can never replay-contaminate measure). Trade-off: per-request SHA-256 (~220 B, sub-µs) is now inside the measured path — negligible vs a Postgres tx, arguably more honest. RTP scenarios use a single fixed signed body; the replay scenario re-sends 2000 pre-applied bodies (the [[decisions#D8]] cached path — intended). Shipped with the benchmark.

6. **Benchmark seed (Q6/Q10 + concern 8).** `scripts/seed-bench.ts`, `npm run seed:bench`. Self-seeds parent accounts FK-safe, then chunked bulk-inserts `actions`: ~1 distinct `game_id` per round (exercises the per-group `COUNT(DISTINCT)` hash/sort [[decisions#D44]] §13); `created_at` spread across a configurable day-span ≤ `RTP_MAX_RANGE_DAYS` (real index range scan); a status mix incl. `applied`+`rolled_back`+the excluded statuses (so the partial-index predicate actually prunes); all CHECKs satisfied. **Bypasses the wallet service** for speed ([[decisions#D19]] 1M×1K < 5min); the bypass is documented (correctness covered by the suite + the runner).
7. **Benchmark output (Q7).** Console progress + per-scenario table (p50/p90/p99/p99.9, rps, non-2xx). Committed `scripts/benchmark-results.md` + embedded in README "Performance". On-demand, not CI. BORDERLINE band: within ~+10% of a D19 target → non-zero exit + "re-run before the §9 tree."
8. **Methodology documentation (Q8).** README "Performance methodology": hardware, tool versions, data state, the 30/60 split + 100-conn rationale, the sign-on-the-fly per-request-HMAC note (post-§5-amendment), a reproduce block.
9. **Miss policy (Q9 — decision tree).** D19 *targets*: `/process` p99<**100ms**/≥3000rps; RTP p99<**200ms**. (The 200ms `/process` line is the 2×-target *escalation* threshold, NOT the pass bar.)

   | Result | Action |
   |---|---|
   | All within D19 targets | Record, done |
   | `/process` p99 ∈ (100,110]ms | BORDERLINE — re-run |
   | `/process` p99 ≥ 110ms OR rps < 2000 | FIX (likely defect) |
   | RTP p99 ∈ (200,220]ms | BORDERLINE — re-run |
   | RTP p99 ∈ (220,~300]ms | DOCUMENT — small gap; roadmap entry |
   | RTP p99 ∈ (300,~500)ms | DOCUMENT with a stronger wrap-up note |
   | RTP p99 ≥ 500ms | BUILD escalation — partitioning / rollup ([[decisions#D37]]/[[decisions#D44]] §13) |

10. **Test strategy (Q11 + concern 5).** Unit: `Σp=1.000`/`Σ(p·m)=0.950` exactly; the seeded-PRNG selector is deterministic; the signed-body shaper produces a correct HMAC. Integration (`--seed`-pinned, 10 users × 200 rounds): run runner → call both RTP endpoints → assert RTP in a deterministic narrow band, pagination round-trip, per-user invariants. The pinned seed eliminates the ~4% chance-fail. The benchmark itself isn't unit-tested — the metrics *are* the test.
11. **File layout + split (Q12).** Runner step: `scripts/runner.ts`, math unit + small-scale integration test, `npm run runner`, README runner section. Benchmark step: `scripts/seed-bench.ts`, `scripts/benchmark.ts`, committed `scripts/benchmark-results.md`, `npm run seed:bench`/`benchmark`, README Performance/methodology. `autocannon` already a devDependency. 2 steps (a 3-way split rejected — seed:bench exists only for the benchmark).

**Alternatives rejected.** 2-outcome payout (too close to the forbidden trivial-95% rule); DB-direct runner (bypasses HMAC); runner-generated seed:bench (minutes-slow; duplicates scenario 1); a cycled finite body pool that wraps (measures the [[decisions#D8]] cached path; corrupts the gate); ±10% integration tolerance without a pinned seed (~4% flaky); report-only per-user verification (under-delivers §5.2 "verify"); always-fix / always-document on any miss (the §9 tree threads both); `--random-bet` v1 (breaks the simple-SE math).

**Decisions touched.** [[decisions#D6]] (unique game_id per round) · [[decisions#D8]] (replay = scenario 3; scenario 1 avoids it) · [[decisions#D17]]/[[decisions#D24]] (HMAC reused) · [[decisions#D19]] (the methodology validating these; §9 = the miss tree) · [[decisions#D37]]/[[decisions#D44]] §13 (escalation gated by the RTP benchmark) · [[decisions#D18]] (partially closed — `--seed` reproducibility; fast-check still deferred) · [[decisions#D42]] (runner respects body limits) · [[decisions#D44]] §15 (`seed-bench.ts` reuses the `seedActions` shape).

---

## D46. RTP read-scale architecture — scheduled worker rollup

**Context.** The benchmark ([[decisions#D45]] §5) **fired the [[decisions#D37]]/[[decisions#D44]] §13 escalation gate as designed**: at 2M `actions` rows the indexed per-user-with-`user_ids` path is **1.4 ms (PASS)**, but the inherently seek-less full-window aggregates miss D19's RTP p99<200ms (per-user *unfiltered* ≈525ms, casino ≈346ms/7-day, 1726ms/30-day single-query, 9463ms + statement_timeout kills @100-conn). `EXPLAIN` confirms a full window scan/aggregate — exactly D44 §13's consciously-deferred limitation. The schema + `actions_rtp_idx` are sound; only the unbounded aggregate is the gap. Locked after a 5-round design brainstorm.

**Decision (LOCKED — implementation lands in a fresh session, not in the benchmark step).**
1. **Totals** (`total_*`/`rolled_back_*`) — additive, rollup-able. Maintained by a **scheduled single-writer worker** into `rtp_user_daily`+`rtp_casino_daily`. The single-writer is the *only* design that maintains the per-`(currency,day)` casino row without a global write-path hot row (in-band cannot — C3/C4) → casino read O(days), <200ms at billions of rows. Cross-day rollback = bucket the delta by `date(target.created_at)` ([[decisions#D44]] §9). Watermark = a statement_timeout-bounded `created_at` cutoff (closes the uuid-PK commit-visibility skew). Read = rollup(interior full days) + raw(≤2 partial edge days) + raw(recency since cutoff). Staleness (≤1–2 min) invisible to consumers (the overlay makes every read exact).
2. **`rounds`** — `COUNT(DISTINCT game_id)` over a window is **mathematically non-additive** (proven across rounds 3–5). Resolution: a round-entity table `rtp_round(... PK(user_id,currency,game_id))` maintained **in-band** (one PK upsert under the existing per-`(user,currency)` `FOR UPDATE` — no new global lock), partitioned by `round_started_at`. The PK eliminates the DISTINCT → `rounds` becomes an additive `COUNT(*)`. **Exactness:** exact for 100% of legitimate/spec/acceptance/runner/benchmark/normal play; the only divergence from raw `COUNT(DISTINCT game_id)` is under cross-day/cross-round `game_id` reuse — the documented `d1_cross_round_exploit` gap — where the round-entity gives a clean **§6-documentable definition** rather than an approximation error. No scalable design can be bit-exact here (irreducible).
3. **Runner** (§5.2) reads RTP via `user_ids`-batched (≤100) queries → the 1.4ms indexed path → read-after-write exact, bypasses rollup/overlay.
4. **Native monthly partitioning of `actions`** by `created_at` = the complementary production add (bounds per-partition index at billions). Stock PG; no compose change.

**Constraints met:** C1 (casino O(days) <200ms) · C2 (in-band exact real-time) · C3 (worker async — `/process` hot path untouched) · C4 (no new global lock) · C5 (stock PG, ≤1 worker) · C6 (exact for all legitimate behaviour; sole residual = the documented cross-round-reuse gap).

**Alternatives rejected:** read replica (orthogonal — doesn't reduce aggregate cost) · native partitioning *alone* (constant-factor, not algorithmic) · TimescaleDB continuous aggregates (probabilistic HLL `rounds`; stale cross-day corrections; DB-swap optics) · in-band totals rollup (cannot maintain casino-daily without a global hot row → C3/C4) · event-log / day-additive / min-max `rtp_round` (relocate or diverge on the non-additive `rounds`).

### D46 — implementation amendment (post-implementation correction)

**Status: SHIPPED. Implemented + reviewed + re-benchmarked.** The design intent is met; the *mechanism* deviates from the locked text below — recorded factually.

1. **Rounds maintenance = recompute-OVERWRITE of ALL metrics, not additive.** A controller-locked deviation from §1's "additive totals". The worker stages every affected `(user,currency,UTC-bucket)` cell (every row born in the refresh window UNION every rollback's *target* day — the cross-day re-touch, [[decisions#D44]] §9) and **recomputes the whole cell from `actions` ground truth**, then `INSERT … ON CONFLICT DO UPDATE` (overwrite). Rationale: (a) `rounds` non-additive (§2) → recompute mandatory regardless; extending it to the cheap SUMs is free; (b) idempotent — re-runs / overlapping windows / crash recovery / cross-day corrections never corrupt a total; (c) eliminates the same-window-vs-cross-window rollback double-count class an additive correction-join is prone to. Scope bounded to the refresh window's affected cells (chunked for backfill). The §2 round-entity `rtp_round` table was **not built** — recompute-overwrite makes the rollup's `rounds` column itself exact-per-bucket; the residual (pt 5) is identical either way.
2. **Watermark assertion = `safetyMargin > 0` boot assert (NOT the plan's `margin >= statement_timeout`).** The plan's implied `safetyMargin >= statement_timeout` is a **plan defect** — with the shipped defaults (`SAFETY_MARGIN_MS=1000`, `statement_timeout=5000`) it makes the default config un-bootable. The cutoff formula already subtracts BOTH (`cutoff = now − statement_timeout − safetyMargin`), which closes the uuid-PK skew per §1; the only boot invariant is a strictly-positive margin (fail-loud in `server.ts` when the worker is enabled). User-approved correction.
3. **Reconciliation-caught worker bug + fix (distinct from the residual).** A `(user,currency,day)` whose actions are ALL excluded-status produced a phantom all-zero rollup row, surfaced by the overlay as a group the raw query omits ([[decisions#D44]] §16 class). Fix: a `HAVING COUNT(*) FILTER (WHERE status IN ('applied','rolled_back') AND action_type IN ('bet','win')) > 0` on BOTH recompute upserts, mirroring the raw row predicate exactly. A fixed bug, NOT the documented residual.
4. **Overlay surface (`sliceRtpWindow` + `buildRtpOverlayQuery`).** `[from,to)` tiles into **interior** (whole UTC buckets ≤ cutoff → the rollup, O(buckets)) + **startEdge/endEdge** (≤2 partial buckets → raw) + **recency** (`created_at > cutoff` → raw). Edge cases unit-tested (midnight-aligned, start/end-edge-only, both+interior, entirely-before-cutoff, entirely-in-recency, spanning-cutoff, sub-day, sub-ms). Precision: the API/repo bind JS `Date` (ms) so the effective boundary is ms even though PG stores µs — documented, not a bug. `backfilled` is a master switch: while false every read raw-falls-back (identical to pre-D46 — the suite stays green); the awaited `onReady` boot backfill (chunked `BACKFILL_CHUNK_DAYS`) sets it true.
5. **Residual (irreducible, §6-defined, NOT the pt-3 bug).** `COUNT(DISTINCT game_id)` is non-additive across a bucket boundary: a `game_id` reused on two buckets makes Σ(per-segment `COUNT(DISTINCT)`) one MORE than a single whole-window `COUNT(DISTINCT)`. Deterministic; **zero in tests / runner / all normal play** (a round's `game_id` is unique by construction); exactly the documented `d1_cross_round_exploit` gap, given a clean positive §6 definition ("a round = a distinct `(user,currency,game_id)`"). Pinned by reconciliation tests `s24`/`s24b` (asserted residual, not a failure).
6. **Re-benchmark — EXPLAIN-driven, DUAL-WINDOW (2M rows, dev workstation, machine-relative per spec §7).** *An earlier version claimed RTP "PASS at realistic concurrency" and blamed the 100-conn miss on "benchmark self-pollution." That was wrong and is **retracted**: a clean RTP-only run with zero `/process` writes still missed at ≥50 conns for the worst-case window — pollution was never the cause. The honest picture is dual-window.* `/process` unchanged: p99 69/80ms (pre-D46 baseline: 69/77ms), non-2xx=0 — the async worker is genuinely off the hot path. Correctness **proven at 2M, not asserted**: overlay (`backfilled=true`) == raw (`backfilled=false`) byte-for-byte, casino + all 1000 users every page. EXPLAIN isolated the cost: the rollup interior scan (≈31/≈1010 pre-aggregated rows) is **0.04–0.15 ms** (the O(days) win works); 99.7% of any latency is the **most-recent un-settled day served raw** (≈37K rows, `COUNT(DISTINCT)` ≈38ms) — served raw **by design** (recency/edge overlay, reconciliation-proven exact). Hence window choice dominates ~260×. Clean RTP-only p99 @ 25/50/75/100 conns: **REALISTIC window** (`to` ≤ a past UTC midnight, pure interior) — casino 6/12/17/24ms, per-user 9/20/26/38ms → **PASS at every concurrency**; **ADVERSARIAL window** (`to` past the cutoff into "now", what canonical `npm run benchmark` uses) — casino 146/228/294/406ms, per-user 193/311/418/556ms → **PASS only ≤25c, MISS at ≥50c** (single-box saturation on the inherent one-day `COUNT(DISTINCT)`). **D45 §9 verdict:** the realistic/operative pattern PASSES D19 at 100c with large margin (the algorithmic 1726ms → 0.15ms collapse is real); the adversarial window-spanning-now pattern is a documented MISS at ≥50c on dev hardware ("document + stronger wrap-up note" band) — intrinsic & correct (bounded to one day, not the old 1.7M-row whole-window scan), surfaced honestly, not bundled/excused. Native monthly `actions` partitioning (§4) remains the production complement for the worst-case live day at billion-row scale.
7. **Post-investigation fix — `ANALYZE` after boot backfill (`src/server.ts`).** A bulk backfill INSERT doesn't update planner stats; without an `ANALYZE` the planner uses stale stats on the interior scan (EXPLAIN-confirmed ~25% worst-case penalty at 2M, a real plan-regression risk as the rollup grows). The boot path runs `ANALYZE` on the rollup tables immediately after the awaited backfill — gated to the actual backfill, failure-safe (logged + tolerated; stale stats are degraded-but-correct). New bug-sensitive test asserts `pg_class.reltuples > 0` post-boot. (`actions`-table stats post-`seed:bench` are a harness/ops concern — the bypassed wallet path means no autovacuum on the bulk seed; production `/process` writes trigger normal autovacuum.)
8. **Hourly-bucket refinement (Option A — user-approved; CLOSES the pt-6 adversarial miss).** The adversarial miss had one EXPLAIN-proven root cause: a **daily** bucket makes the un-rollup-able mutable tail the current *day* (≈37K rows, ≈38ms; @100c ≈406/556ms — MISS). A 5-round brainstorm (A–H) chose **Option A (UTC-day → UTC-hour bucket)** — the only one attacking the root cause (raw tail ÷24) with no new infra, no `/process` hot-path change, same reconciliation invariant (finer unit). Made in place (no new migration): rollup tables renamed `rtp_user_bucket`/`rtp_casino_bucket`, key `bucket timestamptz` = UTC hour-start; worker single-sources `date_trunc('hour', <ts> AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`; slice helper → `RTP_BUCKET_SECONDS = 3600` (epoch-aligned `Math.floor(ms/3.6e6)*3.6e6` ≡ that SQL exactly — UTC has no DST, epoch on an hour boundary; sub-hourly Option F is a documented code-only fallback, never needed); overlay interior `bucket >= $start AND bucket < $end`. **Re-benchmark (clean RTP-only, post-`ANALYZE`, 2M, dual-window):** adversarial single-query 38ms → **1.8 ms** (~21×); concurrency p99 @25/50/75/100c — REALISTIC casino 5/11/18/22ms, users 9/21/24/43ms; **ADVERSARIAL casino 8/17/18/29ms, users 16/31/61/48ms** → **D19 PASS at every concurrency incl. full 100c, BOTH windows**, non-2xx=0, adversarial rps ~5400/2900 (was ~350/250 — box no longer saturated). **Hard gate (adversarial 100c casino AND per-user p99 < 200 ms): PASS (29/48ms)** — no escalation to Option F. **Correctness re-proven:** overlay==raw byte-for-byte at 2M (casino + all users, BOTH windows); 41-scenario reconciliation suite (added `s22b`, an exact hour-boundary ±1ms seam test proving the JS epoch-floor == the worker `date_trunc('hour')`); `s24`/`s24b` re-pointed cross-day → **cross-hour** `game_id`-reuse residual (identical class, still zero in all normal play, §6-definable). Trade-off: boot-backfill ≈14s → ≈173s (≈24× more bucket groups; one-shot, awaited, read-path raw-falls-back while `backfilled=false` — bounded availability, not incorrectness); rollup row count ×~24 (still trivial — `rtp_casino_bucket` = 721 rows / 30 days; native monthly `actions` partitioning §4 remains the billion-row production complement). Net: the [[decisions#D37]]/[[decisions#D44]] §13 escalation gate is **fully closed** — RTP passes D19 at 100c for every query-window pattern over reconciliation-proven-correct results.

**Decisions touched:** [[decisions#D6]]/[[decisions#D44]] §8 (`rounds` semantics — round-entity §6 definition) · [[decisions#D19]] (the RTP p99 gate this satisfies at scale) · [[decisions#D37]]/[[decisions#D44]] §13 (**escalation gate fired — this is the locked fix; closes the deferral**) · [[decisions#D8]] (idempotency replay inserts no row — worker sees nothing) · [[decisions#D40]] (rollback/pre-rollback — status filter, exact).

---

## D47. API surface polish (LOW 3/4/5/7 + [[bugs#BUG-9]])

**Context.** Five non-spec-behavioral API-surface fixes from the security review + the tracked [[bugs#BUG-9]] backlog. No spec-defined behavior changes (status codes and scenario A–J semantics untouched) — envelope/observability/operability polish. DB-integrity + pool-hardening shipped earlier; lifecycle + testing-infra work follows.

1. **`AccountNotFoundError` (code 103) remapped HTTP 404 → 422 (review LOW 3).** 404 envelope-collided with Fastify route-miss 404s and was semantically loose. 422 *Unprocessable Entity* is precise (well-formed request, referenced account doesn't exist) and symmetric with 200/201/202. The domain **code stays 103**. **Supersedes** the [[decisions#D5]]/[[decisions#D35]]/[[decisions#D40]]/[[decisions#D44]] "103→404" grid lines (append-only history retained; this is the live mapping). Single `httpStatusForCode` edit (the `never` guard still covers every ErrorCode).
2. **[[bugs#BUG-9]] CLOSED — uniform error envelope (closes the envelope-leak class).** `setErrorHandler` now normalizes **every** non-domain, non-403 error to the same `{ code, message }` shape; a new global `setNotFoundHandler` (fp-un-encapsulated) does the same for route-miss/unknown-method → `{code:404,message:"Route not found"}`. **Synthetic `code` = the HTTP status** — explicitly **NOT a new `ErrorCode`** (the domain set stays 100/103/200/201/202/204/205/206; domain vs synthetic disambiguated by range/context). The earlier 5xx message scrub is preserved (only the 5xx envelope *shape* changed). The single deliberate exception remains HMAC-auth failure (403, empty body, [[bugs#BUG-1]]) — MUST stay first.
3. **`/ready` readiness probe added; `/health` liveness-only documented (review LOW 4).** `/health` unchanged (always `200 {status:"ok"}`, DB-independent — the container HEALTHCHECK + boot gate; a DB blip must not let the orchestrator kill a live process). New `src/routes/ready.route.ts` `/ready` runs `SELECT 1` → `200 {status:"ready"}` / `503 {status:"not_ready"}` (503 too when no db is configured). The probe never throws.
4. **HMAC_SECRET strength advisory at boot (review LOW 5).** Schema still enforces only `minLength:1` (the docker-compose zero-config `test` default must keep booting). `loadConfig` `console.warn`s when `HMAC_SECRET` is `<16` chars or a known weak value (`test`/`secret`/`password`/`changeme`/`change-me`). **WARN, never throw**; suppressed under `NODE_ENV=test` (the warn is unit-tested by forcing `NODE_ENV=production`). `console.warn` is the deliberate pre-logger exception (config loads before any Pino instance — same rationale as `db/client.ts`).
5. **Cross-account `action_id` existence signal — explicitly documented accepted residual (review LOW 7; amends [[decisions#D26]]).** A global UUID `action_id` lets `/process` reveal whether one exists *somewhere* (never amount/account/state): cross-account rollback → 202, collision → 200/422, unknown-id rollback → 200 pre-rollback success (spec I/J mandate). Bounded by the single-tenant trust model (one shared HMAC secret), 122-bit UUID unguessability, and the spec-mandated I/J behavior. **No code change** — recorded in README "Limitations" #11 + this D26 amendment marker. Multi-tenant fix: scope `action_id` lookups by authenticated client.
