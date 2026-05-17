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

> ⚠️ AMENDED post-soft-reset: fast-check property tests not implemented in b3-redux scope. Decision deferred to phase d (security audit) or phase f (benchmark) — whichever surfaces a property-shaped invariant first. The "60 named tests" intent is currently satisfied by example-based coverage (100 tests at b3-redux completion). NOT silently dropped; explicitly rescheduled.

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

---

## D20. Within-request duplicate action_id

**Question:** What happens when a single request's `actions` array contains two entries with the same `action_id`?

**Decision:** Reject at the route layer (before the service) with `DuplicateActionIdError` — HTTP 422, body `{ code: 200, message: "Duplicate action_id in request" }`.

**Rationale:** `action_id` is the idempotency key (D7). A request with duplicates inside itself is semantically in the same class as cross-request idempotency conflicts (b6 will catch those). Same error code (200, IDEMPOTENCY_CONFLICT) and same HTTP status (422).

**Alternative rejected:** Let the DB PK violation propagate — produces 5xx, which signals "transient server issue" to clients. The actual cause is a client bug (sending duplicate keys), which deserves a deterministic 4xx.

**Implementation location:** route layer (src/routes/process.route.ts), not service. Service is designed for atomic batches of distinct actions; keeping dedupe at the boundary preserves the service contract.

---

## D21. Multi-action batch failure contract: per-batch atomic (all-or-nothing)

> ⚠️ AMENDED by [[decisions#D38]] (b3-redux): core preserved; "bets-first funding" survives verbatim as Pass 1. The all-or-nothing atomicity and bets-funded-by-pre-batch-balance invariants are unchanged; only the framing changed (Pass 1 pre-pass to an in-order Pass 2 with running-balance floor).

**Question:** A request mixes bets and wins. The sum of bets exceeds the current balance, but the wins in the same batch would make the net delta positive. Does the batch apply, or reject?

**Decision:** Per-batch atomic, with a **bets-first funding rule**. Wins in the same batch do NOT fund the bets.
- Compute `totalBet = sum of bet amounts`, `totalWin = sum of win amounts`.
- Rejection check: `totalBet > currentBalance` → reject the ENTIRE batch (bets AND wins), persist every action with `status='rejected'`, `error_code=100`, balance unchanged.
- Otherwise apply every action: persist all with `status='applied'` + `tx_id`, and update balance to `currentBalance - totalBet + totalWin`.
- No half-applied state ever exists.

**Rationale:**
- Spec §2.1 mandates "actions in a single request are processed atomically." Atomic = all-or-nothing for persistence: either every row gets `status='applied'` + balance change, or every row gets `status='rejected'` + no balance change.
- Bets must be funded by the **current** balance, not by future settlement credits arriving in the same envelope. Allowing wins to fund bets would let a client construct a winning batch their balance can't afford by stuffing in unrelated wins — a real aggregator never permits that. Wins in a mixed batch represent settlements of OTHER prior wagers; they cannot retroactively pay for new wagers in the same batch.
- Half-applied batches create reconciliation nightmares for the upstream wallet: which subset did we apply? Industry standard (Hub88, EveryMatrix) treats the request as the unit of atomicity.
- Rejected rows still persist for audit + future idempotency (D8). The audit row guarantees client replays return the same rejection.

**Worked example:** balance=50, `[bet 100, win 300]`. Net delta is +250 but `totalBet (100) > balance (50)` → batch REJECTED. Both rows persisted as `rejected`, balance stays 50.

**Worked example:** balance=50, `[bet 25, win 300]`. `totalBet (25) ≤ balance (50)` → batch APPLIED. Both rows `applied`, balance becomes 50 − 25 + 300 = 325.

**Alternatives rejected:**
- Net-delta funding (wins fund bets in same batch) — breaks the "bets must be funded by current balance" invariant; opens an abuse vector where clients pad batches with wins to over-extend bets.
- Per-action sequential apply with first-failure rollback — breaks "atomic" semantics; produces ordering-dependent results.
- Reject only the offending bet but apply the wins — violates atomicity; complicates idempotency (some rows applied, some rejected within a single action_id-set).

**Implementation:** `src/services/wallet.service.ts` → `processActions` sums totals, branches on `totalBet > balance`, persists every input action with the corresponding status. Balance update on the apply path is `balance - totalBet + totalWin`.

---

## D22. Win prerequisites: permissive (no matching bet required)

**Question:** Must a `win` action correspond to a prior `bet` for the same `game_id` to be applied?

**Decision:** No. A win is accepted as a standalone credit. The aggregator does NOT validate "win matches a prior bet."

**Rationale:**
- Spec scenarios D and F describe a bet followed by a win, but the contract text in §2.1 imposes no "prior bet required" rule. Inferring one would be over-engineering.
- Real aggregators (Hub88, EveryMatrix, SoftSwiss) treat the upstream provider as the source of truth: if the provider says "credit 250," we credit 250. Game-level matching is the provider's responsibility, not the wallet's.
- The cross-round exploit (bet→rollback→win against the same game_id) is the documented known gap from D1 (Story 1, spec-literal). Adding a "win requires bet" check here would partially fix the exploit at the cost of breaking legitimate flows (free spins, bonus wins, promotional credits) — wrong trade-off for a spec-literal implementation.

**Alternatives rejected:**
- Reject win when no applied bet exists for `(user_id, currency, game_id)` — partially mitigates cross-round exploit but breaks free-spin and bonus-credit flows; not spec-required; out of scope for a take-home.
- Defer to phase b5+ — would require backwards-incompatible service changes later; cheaper to lock the contract now.

**Implementation:** `processActions` does NOT query for prior bets. Wins are applied as a positive delta to balance unconditionally (subject to the per-batch atomic check from D21).

---

## D23. Spec arithmetic inconsistencies in scenarios D and F

**Observation:** The spec documents seeded balance `74322001` and gives final balances for scenarios D and F that do not balance against that seed under the documented operations.

| Scenario | Operations                       | Math-correct final | Spec-stated final | Drift |
| -------- | -------------------------------- | -----------------: | ----------------: | ----: |
| D        | bet 100 + win 250 (one request)  | 74322151           | 74322051          |  −100 |
| F        | bet 100 then win 700 (two reqs)  | 74322601           | 74322801          |  +200 |

**Decision:** Assert the math-correct value; flag spec drift in README "Assumptions" section.

**Rationale:**
- The seed value (74322001) and the per-action amounts (100, 250, 700) are unambiguous in the spec. The arithmetic relationship `final = seed − bet + win` is the only meaningful contract — the stated finals appear to be transcription errors.
- Asserting the spec values would force the implementation to be intentionally wrong (e.g., a constant fudge factor, or applying operations against a different seed). Either makes the code unreviewable.
- Tests `acceptance_D__bet_100_plus_win_250_in_one_call__math_correct_balance` and `acceptance_F__bet_100_then_win_700_separate_calls__math_correct_balance` carry the rationale inline so future maintainers don't try to "fix" the assertion to match the spec literal.

**README impact:** Add to README's "Spec gaps observed" / "Assumptions" section, alongside D16 (scenario K typo). Wording:

> Scenarios D and F document final balances that do not balance against the
> documented seed (74322001) under the documented operations. We assert the
> math-correct values (74322151 for D, 74322601 for F) and flag this as a
> transcription error in the spec.

---

## D24. Non-JSON content-types rejected globally

**Decision:** A catch-all `addContentTypeParser('*')` rejects every content-type other than `application/json` with HTTP 415. This guarantees the HMAC verifier (registered only on application/json) is never bypassed by exploiting Fastify's default text/plain parser or any other built-in.

**Rationale:** Defense in depth. Without the catch-all, Fastify's default `text/plain` parser ingests non-JSON bodies and the route's schema layer rejects them with 400 — but the HMAC layer never runs. Today the schema rejects all string payloads so there is no exploit, but closing the bypass now prevents a future regression if any route ever accepts a string-typed body.

**Implementation:** `src/plugins/hmac.ts` calls `fastify.removeAllContentTypeParsers()` first (kills both the default JSON and text/plain parsers), then registers the HMAC-enforcing `application/json` parser, then registers the `*` wildcard rejector. Fastify prefers exact-match registrations over wildcard, so application/json requests still flow through the HMAC verifier and only non-JSON traffic hits the 415 path.

**Test:** `test/integration/routing.spec.ts → content_type_unknown_no_hmac_bypass` sends a non-JSON body with a deliberately INVALID `HMAC-SHA256` header; the response is 415 (not 403), confirming the request was rejected before the HMAC code ran. Response body (Fastify default envelope): `{"statusCode":415,"error":"Unsupported Media Type","message":"Unsupported Media Type"}`.

---

## D25. Rollback semantics: spec-literal mirror

> ⚠️ AMENDED by [[decisions#D38]] (b3-redux): persistence clause revised — rollback row stores TARGET's amount (or NULL on pre_rollback_pending) and ENVELOPE game/game_id/finished, since rollback wire shape has neither client amount nor client game_id. State table semantics unchanged.
> ⚠️ IMPLEMENTED b5-redux — see [[decisions#D40]] for the tx_id revision (pre_rollback_pending rows get a fresh tx_id at insert) and the canonical check order.

**Question:** When a `rollback` action targets a prior action, what balance delta and what state transition does the system apply, and which target states are not rollbackable?

**Decision:** A rollback mirrors the target action's balance effect and is classified per a fixed state table:

| Target | Effect |
|---|---|
| `action_type='bet'`, `status='applied'` | credit `target.amount` back; target `applied → rolled_back`; rollback row `status='applied'` + `tx_id` |
| `action_type='win'`, `status='applied'` | debit `target.amount`; target `applied → rolled_back`; rollback row `status='applied'` + `tx_id` |
| `action_type='rollback'` (any status) | reject, code **201** (rollback-of-rollback) |
| target `status='rejected'` | reject, code **202** (never applied — nothing to reverse) |
| target `status='rolled_back'` | reject, code **202** (already reversed) |
| target `status='pre_rollback_pending'` | reject, code **202** (target is itself a pending rollback) |
| target `status='noop_matched_pre_rollback'` | reject, code **202** (target was already neutralized) |
| target not found in DB | persist rollback as `pre_rollback_pending` (see [[decisions#D30]]) |

The rollback action row persists with the CLIENT's stated `amount`/`game_id` for audit; the balance delta uses the TARGET's `amount × sign` (`+1` for rollback-of-bet, `−1` for rollback-of-win). A rollback row is terminal: it persists as `applied` (happy path) or `rejected` (error path), never `rolled_back`.

**Rationale:** Spec §2.2 defines rollback as the reversal of a single prior action keyed by `original_action_id`. Mirroring the target's own amount (not the client's) guarantees the reversal is exact even if the client misstates the amount — the wallet is the source of truth for what was actually applied. The 201/202 split matches [[decisions#D5]]: 201 is structurally impossible-to-reverse (a rollback), 202 is "the original is not in a reversible state."

**Worked example (state table):** balance=1000. `bet 100` applied → balance 900, bet row `applied`. `rollback(original=bet)` → delta `+100` (target is a bet) → balance 1000; bet row `applied → rolled_back`; rollback row `applied` with `tx_id`. A second `rollback(original=bet)` → target now `rolled_back` → reject **202**. A `rollback(original=firstRollback)` → target `action_type='rollback'` → reject **201**.

**Alternatives rejected:**
- Use the client's stated amount for the balance delta — lets a buggy/malicious provider over- or under-credit on reversal; the wallet must reverse exactly what it applied.
- Allow rollback of a `rejected` original (no-op success) — hides provider bugs; 202 surfaces the contradiction.

**Implementation:** `src/services/wallet.service.ts` rollback path classifies each rollback against the target fetched via `findActionById` inside the request transaction; `src/models/errors.ts` adds `RollbackOfRollbackError` (201) and `OriginalNotRollbackableError` (202).

---

## D26. Cross-currency / cross-user rollback: strict scope match

> ⚠️ IMPLEMENTED b5-redux — closed by [[decisions#D40]] (scope check is the first state-machine branch after not-found; generic 202 message, no sub-case oracle).
> ⚠️ AMENDED phase d 2/3 — the residual coarse cross-account `action_id` *existence* signal (never amount/account/state; bounded by single-tenant trust + 122-bit UUID + spec-mandated I/J) is now an explicitly **documented accepted residual** — see [[decisions#D47]] §5 + README "Limitations" #11. No code change; the canonical check order already prevents the per-sub-case state oracle.

**Question:** `action_id` is globally unique ([[decisions#D7]]), so a rollback's target can be looked up without knowing the account. Must the request's `(user_id, currency)` match the target's?

**Decision:** Yes — strict scope match. The target lookup by `action_id` is unqualified (global uniqueness), but after the row is found, `request.user_id === target.userId` AND `request.currency === target.currency` is required. Any mismatch → reject with code **202** (cross-account, folded into ORIGINAL_NOT_ROLLBACKABLE).

**Rationale:** A rollback applies a balance delta to the requesting `(user_id, currency)` account row (the one locked `FOR UPDATE`). Crediting/debiting account A based on an action that belongs to account B would corrupt both ledgers. The provider must roll back within the same scope it placed the action.

**Worked example:** `bet 100` by `(userA, USD)` applied. Request `{ user_id: userA, currency: EUR, action: rollback, original_action_id: <bet> }` → target found but `target.currency='USD' ≠ 'EUR'` → reject **202**, no balance change to either account.

**Alternatives rejected:**
- Apply the delta to the target's own account regardless of the request scope — the request's HMAC + account lock are for the requested account; mutating a different account row outside the lock is a concurrency and authorization hole.

**Implementation:** scope check in the rollback classifier, after `findActionById`, before computing the delta.

---

## D27. Rollback in mixed batch: pure-rollback exclusive

> ⚠️ RETIRED by [[decisions#D38]] (b3-redux, Q5 Option E): mixed bet+win+rollback batches are permitted per spec §2.1 example. No route-layer homogeneity guard. Code 203 retired.

**Question:** May a single `/process` request's `actions` array mix `rollback` with `bet`/`win`?

**Decision:** No. A request is EITHER all `rollback` OR all non-rollback (`bet`/`win`). A mixed array → reject at the **route layer** with `MixedBatchTypeError` (see [[decisions#D33]], code 203 / HTTP 400) BEFORE the service runs. Multiple rollbacks in one request ARE allowed; multiple bets/wins (and bet+win) in one request remain allowed (b3/b4 unchanged).

**Rationale:** Rollback funding (D28) composes deltas differently from bet/win funding (D21) — a bet credits nothing while it waits on a same-batch rollback credit, and letting a rollback-credit fund a same-batch bet would re-introduce the abuse vector D21 closes. Keeping the two batch shapes disjoint makes each funding rule provable in isolation and keeps the service's two code paths non-interleaved. Real aggregators send settlement and reversal envelopes separately.

**Alternatives rejected:**
- One unified funding pass over bet+win+rollback — couples two independently-audited rules; a rollback credit funding a bet in the same envelope is exactly the over-extension D21 forbids.
- Enforce in the service — the service contract stays "homogeneous atomic batch"; boundary rejection keeps it clean and gives a deterministic 4xx (same reasoning as [[decisions#D20]]).

**Implementation:** `src/routes/process.route.ts`, after the D20 dedupe loop and before building the internal action list: if `actions` contains both a rollback and a non-rollback, throw `MixedBatchTypeError`.

---

## D28. Rollback funding rule: D11-strict, batch-atomic

> ⚠️ ABSORBED by [[decisions#D38]] (b3-redux, Q5 Option E): the separate rollback-funding rule becomes Pass 2's in-order non-negative running-balance floor. No distinct rollback funding concept.

**Question:** A pure-rollback batch nets to a balance change. When is it rejected?

**Decision:** Pre-apply check over the applicable (classified-`applied`) rollbacks only:
`balanceAfter = currentBalance + Σ(rollback-of-bet credits) − Σ(rollback-of-win debits)`.
If `balanceAfter < 0` → reject the ENTIRE batch with code **100**; every rollback row in the batch persists `status='rejected'`, `errorCode=100`; targets untouched; balance unchanged. Otherwise apply all (see D25 per-row classification for 201/202/pre-pending rows, which do NOT contribute to the delta).

**Rationale:** [[decisions#D11]] (no negative balance globally) explicitly covers win-rollbacks (a debit). Mirrors [[decisions#D21]]'s all-or-nothing atomicity: a rollback batch either fully applies or fully rejects on the funding rule — no half-applied ledger. Per-row 201/202/pre-pending classification is orthogonal to the funding check (those rows change no balance, so they persist with their classified status regardless of the funding outcome).

**Worked example:** balance=200. `[rollback-of-bet 50, rollback-of-win 100]` → delta `+50 − 100 = −50` → `balanceAfter=150 ≥ 0` → apply all; balance 150; both targets `applied → rolled_back`. balance=200, `[rollback-of-bet 50, rollback-of-win 300]` → delta `−250` → `balanceAfter=−50 < 0` → reject ALL with code 100; both rollback rows `rejected`/100; both targets stay `applied`; balance stays 200.

**Alternatives rejected:**
- Per-rollback sequential apply with first-negative stop — ordering-dependent, breaks atomicity.
- Allow the batch and clamp balance at 0 — silently loses money; violates D11.

**D28 × D30 precedence:** when the funding check fails, the "entire batch" wording governs — EVERY rollback row in the batch persists `rejected`/`errorCode=100`, including any `pre_rollback_pending`-classified or 201/202-classified sibling rows (their verdict is flattened). A pre-rollback that shares a batch with a funding-failing applicable rollback does NOT survive as `pre_rollback_pending`; the client must resend it. Net effect is consistent (those rows changed no balance anyway); the batch-atomic contract from D21 is honored literally for the rollback batch.

**Implementation:** `src/services/wallet.service.ts` rollback path: classify all → sum deltas of the `applied` set → one funding branch → persist + one `updateBalance`.

---

## D29. State transitions: single-direction, terminal rollback rows

> ⚠️ IMPLEMENTED b5-redux — closed by [[decisions#D40]] (`markRolledBack` is the only transition, guarded `WHERE status='applied'`; in-batch transitions overlaid via `inBatchTargets`).

**Question:** Which state transitions are legal during rollback-apply?

**Decision:** `applied → rolled_back` is the ONLY transition rollback-apply performs (on the target). Rollback action rows are terminal — they never become `rolled_back` (any rollback targeting one → 201, D25). `rolled_back`, `rejected`, `pre_rollback_pending`, `noop_matched_pre_rollback` are all terminal w.r.t. further rollback (any rollback targeting one → 202, D25). There is no "undo the undo."

**Rationale:** A single-direction, terminal-row model makes the audit history append-only in spirit (only one column flips, once, on the target) and makes 201/202 unambiguous. Re-rollback semantics are undefined in the spec and would require a counter/stack — out of scope and a known abuse surface.

**Implementation:** the only `UPDATE actions SET status='rolled_back'` is on the classified-applied targets; no code path writes any other status onto an existing row.

---

## D30. Non-existent original action: pre-rollback persistence (b7 absorbed into b5)

> ⚠️ AMENDED by [[decisions#D38]] (b3-redux): pre-rollback logic unchanged; pre_rollback_pending row's amount is NULL (no client amount), game/game_id/finished from envelope. Matching/noop behavior preserved.
> ⚠️ IMPLEMENTED b5-redux — see [[decisions#D40]]: pre_rollback_pending AND noop_matched_pre_rollback rows get a fresh tx_id at insert (Q1); the noop lookup is scope-matched (Q3 OPEN-1, D26-consistent); D30.5 noop-survives-funding-fail confirmed (overflow excepted).

**Question:** A rollback arrives whose `original_action_id` is not yet in the DB (reversal before settlement). What happens, and what happens when the matching bet/win later arrives?

**Decision:**
1. Rollback with unknown `original_action_id` → persist the rollback row `status='pre_rollback_pending'`, no balance change, no `tx_id`. (Stored forever — [[decisions#D9]], no TTL.)
2. When a later `bet`/`win` arrives whose `action_id` equals an existing `pre_rollback_pending` row's `original_action_id`:
   a. the bet/win persists `status='noop_matched_pre_rollback'`, no balance change, no `tx_id`;
   b. the pending pre-rollback row stays `pre_rollback_pending` forever;
   c. the bet/win returns a success-shaped response with `tx_id: null`.
3. A second incoming rollback for a target that already has a `pre_rollback_pending` row → reject **202** (target is itself a pending rollback, D25).
4. The bet/win path MUST check for a matching `pre_rollback_pending` row BEFORE applying normal funding logic, while holding the account row `FOR UPDATE` (concurrency: prevents a bet applying then a concurrent rollback seeing it as `applied` instead of pre-empting it).
5. **Matched-noop rows are NOT state-changing and persist as `noop_matched_pre_rollback` regardless of batch funding outcome.** In a non-rollback batch where some bets/wins match a pre-rollback and others are normal, only the non-matched contribute to the D21 funding check; if the non-matched fail funding, the state-changing rows reject per D21 but the matched-noop rows still persist as `noop_matched_pre_rollback` (a non-event cannot be "rejected for insufficient funds").

**Rationale:** Spec scenarios I and J require a pre-rollback to neutralize a later matching bet/win. Out-of-order delivery (reversal before settlement) is normal in aggregator integrations. Persisting forever (D9) avoids inconsistency if the original is merely delayed. The `FOR UPDATE` requirement closes the bet-applies-then-rollback-sees-applied race. Treating matched-noop as never-rejectable keeps D21's contract scoped to rows that actually move money — a no-op has no funding to fail.

**Worked example (scenario I):** balance=X, no prior bet. Request 1 `{action: rollback, original_action_id: B, amount:100, game_id:G}` → rollback row `pre_rollback_pending`, `tx_id=null`, balance X. Request 2 `{action: bet, amount:100, action_id: B, game_id:G}` → bet row `noop_matched_pre_rollback`, `tx_id=null`, balance X. 2 rows total, balance never moved.

**Worked example (matched-noop in failing batch):** balance=50. Pre-existing `pre_rollback_pending` for `action_id=B1`. Request `[bet B1 amount 10 (matches pre-rollback), bet B2 amount 100 (normal)]` (all non-rollback → D27 allows). B1 → `noop_matched_pre_rollback` (non-event). Funding check uses only B2: `totalBet=100 > 50` → B2 rejected/100. Final: B1 = `noop_matched_pre_rollback` (`tx_id=null`), B2 = `rejected`/100, balance 50.

**Alternatives rejected:**
- Reject a rollback with unknown original → breaks scenarios I/J; out-of-order delivery is legitimate.
- Apply the bet/win then immediately roll it back when the pre-rollback exists → two balance moves + extra rows for a guaranteed net-zero; the noop is simpler and matches the spec's "noop" wording.
- Reject matched-noop rows when a sibling normal bet fails funding → punishes a non-event for an unrelated row's funding failure; contorts the code (the noop branch would need to know the batch's funding result).

**Implementation:** `src/db/actions.repository.ts` adds `findPendingPreRollbackForAction(db, actionId)`; `wallet.service.ts` non-rollback path checks it per action under the account `FOR UPDATE` lock before the D21 sum.

---

## D31. Schema for rollback action: full, lenient

> ⚠️ REVISED by [[decisions#D38]] (b3-redux): rollback wire schema is `{ action: 'rollback', action_id, original_action_id }` — 3 fields only. No client `amount`, no client `game_id`. Server uses target's amount for the delta; envelope provides game/game_id/finished.
> ⚠️ IMPLEMENTED b5-redux — see [[decisions#D40]] (Q9: 3-way `Type.Union`, proven anyOf mechanism, unchanged Ajv config).

**Question:** What is the wire schema for a `rollback` action?

**Decision:** Required fields only, `additionalProperties: false`:
`action: Literal('rollback')`, `action_id: Uuid`, `original_action_id: Uuid`, `amount: Amount` (Integer ≥ 1, ≤ MAX_SAFE_INTEGER), `game_id: Uuid`. No `finished` field (matches the no-`finished` pattern from `win`). For an applied target the server uses the TARGET's amount for the balance delta but persists the CLIENT's stated `amount`/`game_id` in the rollback row for audit; for `pre_rollback_pending` rows (no target exists) the client's stated `amount`/`game_id` ARE the persisted values.

**Rationale:** Symmetry with bet/win wire shape; `original_action_id` is the new required key. `additionalProperties:false` per branch keeps the boundary strict ([[bugs#BUG-3]]). `amount`/`game_id` required even though the server may not use `amount` for the delta — the provider always knows what it intended; we audit it and (D22 stance) trust `game_id` without cross-checking a prior bet.

**Alternatives rejected:**
- Omit `amount` from the rollback schema (server derives from target) — loses the provider's stated intent for audit; breaks pre-rollback (no target to derive from).
- Add an optional `finished` — meaningless for a reversal; `win` already establishes the no-`finished` precedent.

**Implementation:** `src/schemas/process.ts` `RollbackActionSchema`; `ActionSchema = Type.Union([Bet, Win, Rollback])`.

---

## D32. Three-way action union under Ajv strict

**Question:** Does widening `ActionSchema` from a 2-way to a 3-way `Type.Union` with `additionalProperties:false` on each branch still reject unknown action types and extra fields with 400?

**Decision:** Yes — keep the existing `Type.Union([...])` pattern, just add the third branch. TypeBox `Type.Union` emits JSON-Schema `anyOf`; the three branches are disjoint by their `action` literal discriminator, so a valid rollback matches exactly one branch and an extra/unknown field fails all three (each is `additionalProperties:false`) → Ajv 400. No `discriminator`/`oneOf` keyword change needed; the project's Ajv config (`removeAdditional:false, coerceTypes:false`) is unchanged.

**Rationale:** The 2-way union already proves the mechanism under this exact Ajv config (`win_extra_field` and `mixed_batch_with_unknown_action_type` pass with 400). A 3-way `anyOf` is mechanically identical with one more disjoint member; no behavioral change. Verified against TypeBox docs (Ajv setup) + the existing passing tests rather than introducing an Ajv `discriminator`, which would add a keyword dependency for no gain.

**Alternatives rejected:**
- Switch to Ajv `discriminator: { propertyName: 'action' }` — requires `discriminator:true` in Ajv options and `oneOf`; more config surface, no behavioral benefit over the proven `anyOf` approach.

**Implementation:** `src/schemas/process.ts` one-line union widening; b5 validation-matrix tests lock the 400 behavior for the rollback branch.

---

## D33. Error code for mixed-batch-type rejection: 203 / HTTP 400

> ⚠️ RETIRED by [[decisions#D38]] (b3-redux, Q5 Option E): code 203 MIXED_BATCH_TYPES removed from ErrorCode, httpStatusForCode, and the D5 grid. Mixed batches are permitted per spec §2.1.

**Question:** [[decisions#D27]] needs an error for mixing rollback with bet/win. [[decisions#D5]] reserves 100/103/200/201/202. What code and HTTP status?

**Decision:** New domain error code **203** `MIXED_BATCH_TYPES`, mapped to **HTTP 400**, structured body `{ code: 203, message: "Cannot mix rollback with bet/win in one request" }`. Implemented as a `DomainError` subclass `MixedBatchTypeError` so it routes through the consolidated error handler (consistent `{code,message}` shape), NOT a raw `Error` with `statusCode:400` (which would emit Fastify's default envelope — the inconsistency called out in [[bugs#BUG-6]]).

**Rationale:** It is a client-shape error (like validation) → 400, not 422. Reusing a raw 400 would lose the structured body and diverge from every other domain error. Adding it to the `ErrorCode` frozen object forces a compile-time mapping in `httpStatusForCode`'s exhaustive `switch` (the `never` guard, [[bugs#BUG-4]]) — a new code can never silently 500.

**D5 table addendum:**

| Code | Constant | Meaning | HTTP |
|---|---|---|---|
| 203 | MIXED_BATCH_TYPES | rollback mixed with bet/win in one request | 400 |

**Alternatives rejected:**
- Raw `Error` + `statusCode:400` — Fastify default envelope, inconsistent shape ([[bugs#BUG-6]] class of problem).
- Reuse 200 (idempotency) — semantically wrong; this is a batch-composition error, not an idempotency conflict.

**Implementation:** `src/models/errors.ts` adds `MIXED_BATCH_TYPES: 203` to `ErrorCode` and `MixedBatchTypeError`; `src/plugins/error-handler.ts` `httpStatusForCode` adds `case ErrorCode.MIXED_BATCH_TYPES: return 400`.

---

## D34. Sum-overflow as a structured domain error (b5.1)

**Question:** The pre-existing sum-overflow guard in `src/routes/process.route.ts` threw a raw `Error & { statusCode: 400 }`, producing Fastify's default 4xx envelope (`{statusCode,error,message}`) — inconsistent with the project's `{code,message}` `DomainError` shape. Stay raw, or route through `DomainError`?

**Decision:** New domain error `AmountSumOverflowError`, code **204**, HTTP **400**, structured body `{"code":204,"message":"Sum of action amounts exceeds MAX_SAFE_INTEGER"}`. Routes through the consolidated error handler like every other domain error.

**Rationale:** Envelope consistency. The project commits to `{code,message}` as the wire shape for every domain error. Mixing envelope shapes within one handler is the [[bugs#BUG-6]] class of problem — tolerable as a "low-risk operational error" until a sibling `DomainError` (`MixedBatchTypeError` 203, also HTTP 400) lands next to it and makes the divergence visible. Closing it now prevents a future regression and removes an undocumented exit shape.

**D5 table addendum:** code **204** = `AMOUNT_SUM_OVERFLOW` = HTTP **400**.

**Alternatives rejected:** Leave as a raw `Error` — inconsistent envelope, undocumented exit shape, [[bugs#BUG-7]].

**Implementation:** `src/models/errors.ts` adds `AMOUNT_SUM_OVERFLOW: 204` + `AmountSumOverflowError`; `src/routes/process.route.ts` replaces the raw throw with `throw new AmountSumOverflowError()`; `src/plugins/error-handler.ts` `httpStatusForCode` fall-through-groups `204` with the existing 400 codes. Tests `win.spec.ts → batch_sum_overflows_max_safe_integer_rejected_code_204` asserts the exact bytes. Note: `bet.spec.ts → bet_amount_exceeds_max_safe_integer_returns_400` is NOT a 204 case — a single 20-digit amount is rejected by Ajv's per-action `maximum:MAX_SAFE_INTEGER` bound (Fastify validation envelope, 400) before the route sum-guard runs; only the multi-amount SUM exceeding MAX_SAFE reaches `AmountSumOverflowError`.

---

## D35. 415 response shape: structured domain error (b5.1)

**Question:** The catch-all content-type parser from [[decisions#D24]] produced its 415 via Fastify's default envelope ([[bugs#BUG-6]]). Use the project's `{code,message}` shape instead?

**Decision:** New domain error `UnsupportedMediaTypeError`, code **205**, HTTP **415**, structured body `{"code":205,"message":"Unsupported Media Type"}`. The catch-all parser passes it to its `done` callback; it routes through the consolidated handler.

**Rationale:** Same as D34 — envelope consistency across every error path, including the defense-in-depth 415 (which closes the HMAC bypass per D24). Verified: Fastify routes content-type-parser errors through `setErrorHandler` (same mechanism the 403 empty-body path relies on, [[bugs#BUG-1]]); a `DomainError` from the parser hits the `instanceof DomainError` branch and yields 415 + `{code:205,message}` with NO error-handler change beyond mapping the new code.

**D5 table addendum:** code **205** = `UNSUPPORTED_MEDIA_TYPE` = HTTP **415**.

**Alternatives rejected:** Leave the Fastify default envelope — the inconsistency [[bugs#BUG-6]] flags; now closed.

**Implementation:** `src/models/errors.ts` adds `UNSUPPORTED_MEDIA_TYPE: 205` + `UnsupportedMediaTypeError`; `src/plugins/hmac.ts` catch-all `addContentTypeParser('*')` passes `new UnsupportedMediaTypeError()` to `done`; `src/plugins/error-handler.ts` `httpStatusForCode` adds `case ErrorCode.UNSUPPORTED_MEDIA_TYPE: return 415`. Tests `routing.spec.ts → content_type_*_code_205` + `content_type_unknown_no_hmac_bypass` assert exact bytes (the bypass test keeps its `not.toBe(403)` closure assertion).

**Consolidated D5 grid (post-b5.1):** 100→400, 103→404, 200/201/202→422, 203→400, 204→400, 205→415.

---

## D36 (note, not a new code). Invalid-JSON path envelope — KNOWN GAP, deferred

**Observation:** `src/plugins/hmac.ts`'s `application/json` parser still emits its "Invalid JSON" failure (good HMAC, malformed body) as a raw `Error & {statusCode:400}` → Fastify default envelope, same class as the now-closed [[bugs#BUG-7]]. Surfaced during the b5.1-1 code review once 204/205 made envelope consistency the norm.

**Decision:** NOT fixed in b5.1. The b5.1 scope deliberately locked the new error codes to 204/205 (D34/D35); converting the JSON-parse path needs its own code + decision and would change the body shape of an HMAC-contract path asserted by `auth.spec.ts → sig_check_runs_before_json_parse__good_sig_with_malformed_json_returns_400`. Tracked as [[bugs#BUG-9]] for a future sub-phase; not bundled into the b5 commit. The 403 empty-body path is a deliberate spec exception (must stay raw, not `{code,message}`).

---

## D37. RTP query scale strategy — deferred to phase e (not a b3/b4/b5-redux blocker)

**Question:** The b3-redux schema denormalizes `game`/`game_id`(text)/`finished` onto `actions` rows (Q2 Option B), making D6's rounds metric a single-table aggregate: `COUNT(DISTINCT game_id) WHERE action_type='bet' AND status='applied' AND created_at IN window`. At the D19 scale target (≈1M rounds × 1K users, billions of rows long-term) a naive `COUNT(DISTINCT)` full-scan will not hold the RTP p99 < 200ms bar. Solve now, or defer?

**Decision:** Schema stays denormalized now — **no `rounds` table** (Q2 Option B locked). The scale strategy is an explicit **phase e** deliverable, designed alongside the `/reports/rtp/users` + `/reports/rtp/casino` contracts and validated by the phase f benchmark. Candidate techniques to evaluate then (not pre-committed): range partitioning of `actions` by `created_at`; a rollup / materialized view of `(game_id → first applied bet, window)` or an `rtp_rounds_summary`; covering / partial indexes scoped to `action_type='bet' AND status='applied'`. **This is NOT a blocker for b3-redux / b4-redux / b5-redux** — the D6 query is *correct* under Option B today, merely not yet scale-tuned.

**Rationale:** Avoid premature optimization. The exact access pattern (time-window + currency + per-user vs casino-wide filters) is only fully known once the RTP endpoint contracts exist (phase e); the partitioning-vs-materialized-view trade-off depends on real benchmark numbers (phase f). Locking a `rounds` table now (Q2 Option A) to "pre-solve" scale would also cost the per-request `finished` audit history and add a join with zero benefit to the D6 query (see Q2 analysis). Recorded here so a future reviewer sees scale was consciously scheduled, not missed.

**Alternatives rejected:** Build the rounds/summary table in b3-redux — premature; access pattern unknown until phase e; forfeits Q2-B's audit-history and single-table-aggregate advantages before any benchmark justifies the cost.

---

## D38. Wire-shape correction track (b3-redux) — supersedes parts of D21/D25/D27/D28/D30/D31/D33

**Context:** b3–b5.1 were built against a paraphrased wire shape and soft-reset to b2. The corrected spec §2.1 shape moves `game`/`game_id`/`finished` to the **request envelope** (not per-action) and makes `rollback` a 3-field action `{action, action_id, original_action_id}`. The full re-brainstorm (Q1–Q7) + Q4×Q5 composition lock governs the rebuild. This entry records the deltas; unrevised decisions stand.

**Locked outcomes:**

- **D21 — AMENDED (core preserved).** "Bets-first funding" survives verbatim as **Pass 1**: `Σ amount` over `verdict=NEW ∧ action='bet'` vs `preBatchBalance`; `>` ⇒ reject the whole batch (all NEW rows `rejected`/100, replays untouched, no balance change). Wins/rollback credits never raise the Pass 1 gate. All-or-nothing atomicity unchanged. Only the framing changed: Pass 1 is now the pre-pass to an in-order Pass 2 (Q5 Option E).
- **D25 — persistence clause AMENDED.** Rollback delta still mirrors the **target's** amount. The "persist client's amount/game_id" clause is void — rollback has neither; persist target's amount (or NULL when pre-pending) and the **envelope** game/game_id/finished. (b5-redux.)
- **D27 — RETIRED.** Mixed bet+win+rollback batches are permitted (spec §2.1 example + "process in request order, atomically"). No route-layer homogeneity guard.
- **D28 — ABSORBED.** The separate rollback-funding rule becomes **Pass 2**'s in-order non-negative running-balance floor (catches rollback-of-win debits). No distinct rollback funding concept. (b5-redux.)
- **D30 — persistence clause AMENDED.** Pre-rollback logic stands; the `pre_rollback_pending` row's `amount` is `NULL` (no client amount), `game`/`game_id`/`finished` from envelope. (b5-redux.)
- **D31 — REVISED.** Rollback wire schema = `{ action: Literal('rollback'), action_id: Uuid, original_action_id: Uuid }` only. No `amount`, no `game_id`. (b5-redux.)
- **D33 / code 203 `MIXED_BATCH_TYPES` — RETIRED.** Removed from `ErrorCode`, `httpStatusForCode`, and the D5 grid. Consolidated D5 grid (b3-redux): `100→400, 103→404, 200→422, 204→400, 205→415` (201/202 reserved for b5-redux; 203 gone).

**New (b3-redux):**

- **Q2 = denormalize** `game`(text)/`game_id`(text, opaque — NOT uuid)/`finished` onto `actions` rows.
- **Q3 = single `actions` table, `amount` nullable** (target's amount on applied rollback, NULL on pre-pending). `CHECK (action_type='rollback' OR amount IS NOT NULL)` + forward-looking `CHECK (action_type!='rollback' OR original_action_id IS NOT NULL)`.
- **Q4 = in-tx pre-check classifier** (`NEW | REPLAY(echo verbatim) | PAYLOAD_MISMATCH`) + cross-account `23505`/`actions_pkey` catch → `IdempotencyConflictError` (code 200 / HTTP 422). Payload-identity tuple = `(user_id, currency, action_type, amount, original_action_id)`; envelope fields excluded. D20 within-request dedupe stays route-level. **b6 eliminated** — idempotency ships in b3-redux (scenario H is a bet replay).
- **Q5 = Option E** — Pass 1 (bets-first vs preBatchBalance) then Pass 2 (in request order, atomic, non-negative running floor). Replays contribute 0 to both passes.
- **Envelope (C4):** PAYLOAD_MISMATCH/23505 → 422 `{code:200}`; Pass1/Pass2 fail → 4xx `{code:100}` no transactions; pass + ≥1 NEW applied or ≥1 REPLAY non-rejected → 200 `{game_id,transactions,balance}`; all-REPLAY all-rejected → cached rejection `{code,message}` no transactions.

**Sub-phase plan:** b3-redux (envelope + bet + cross-request idempotency) → b4-redux (win) → b5-redux (rollback + pre-rollback + in-batch target resolution G1) → c (Docker) → d (security) → e (RTP + D37) → f (runner + benchmark).

---

## D39. Win action, balance-range guard, and `finished` optionality (b4-redux)

**Win action (Q2/Q3 confirmed).** `ActionSchema` widened to `Type.Union([BetActionSchema, WinActionSchema])` (proven 2-way disjoint-union mechanism). Win wire shape mirrors bet (`{action:'win', action_id, amount}` — no game_id/finished). Pass 1 reduce now discriminates: only NEW **bets** contribute to the funding gate; wins contribute 0 (D21-amended anti-abuse invariant — a settlement credit never extends wager capacity). Pass 2 walk: bet `−amount`, win `+amount`, REPLAY 0; the non-negative floor only ever trips on a bet (a credit cannot). D22 stands — a win is a standalone credit, no prior-bet validation. Classifier unchanged (`originalActionId === null` correct for bet AND win; cross-type same-`action_id` → `actionType` mismatch → 422/code 200). b5-redux must generalize the `=== null` once rollback (which carries `original_action_id`) lands.

**Sum-overflow + balance-range guard (Q1 resolution, with an implementation correction).** Route-layer per-type sum guard: `totalBet`/`totalWin` summed separately, either `> MAX_SAFE` → `AmountSumOverflowError` (code 204). 204 message broadened to `"Sum or resulting balance exceeds MAX_SAFE_INTEGER"`. No new error code; D5 grid unchanged.

The resulting-balance guard, however, is implemented **service-side, pre-write** — NOT the "route-level post-success check on `result.balance`" the Q1 lean/this entry's draft proposed. **Why the correction:** `processActions` commits its tx (INSERT + balance UPDATE) before returning, so a route-level post-success 204 would *persist an out-of-range balance and the action row*, poisoning the account — every subsequent balance lookup would throw an uncaught `RangeError` in the BigInt reply serializer (→ 500). The brainstorm's own E4 test mandates "no rows inserted", which is impossible with a post-success check. The resulting balance depends on the DB balance (read only inside the service under `FOR UPDATE`), so the only correct place is the service, before any write. Mechanism: a new payload-less `TxResult` kind `balance_overflow`; the service returns it when `running > MAX_SAFE` *before* `insertActions`/`updateBalance`; the route maps it to `AmountSumOverflowError` (400 / code 204). This is a minimal, principled service-contract extension (one discriminated union member, no new error code, no D5-grid change, no b3-redux behavior change). Correctness (never poison an account) outranks the surface-minimalism the "no service-contract change" lean was protecting; the user explicitly invited "pick the cleaner option during implementation."

**`finished` optionality — revision of [[decisions#D38]] Open Item #2.** Spec scenarios D, F-req1, G-req1, H (both requests) omit `finished` at the envelope. b3-redux wrongly required it. b4-redux: `ProcessEnvelope.finished` → `Type.Optional`; `EnvelopeContext.finished: boolean | undefined`; persisted `null` when absent. **No semantic gating on the value** — `finished` is audit metadata (a provider hint that the round is terminating), NOT state. Rejecting actions after `finished:true` would break legitimate flows (late settlements, manual adjustments, rollback-after-fraud); the wallet trusts the provider's action sequence ("finished is a HINT, not a STATE"). Scope verified across all spec scenarios: only `finished` is ever omitted — `game`/`game_id` are always present when `actions` are present; the optional fix is scoped to `finished` only.

**Behavioral changes recorded (deliberate, not regressions):**
1. b3-redux test `envelope_missing_finished_when_actions_present` asserted 400 → inverted to `..._is_legal` asserting 200.
2. b3-redux test `batch_sum_overflows…code_204` asserted the old 204 message → updated to the broadened message.

**Implementation:** `schemas/process.ts` (Win schema + union + finished optional), `models/action.ts` (WinAction, Action union, EnvelopeContext.finished optional, `balance_overflow` TxResult kind), `models/errors.ts` (broadened 204 message), `services/wallet.service.ts` (Pass 1 discrimination, Pass 2 win path, pre-write balance guard, classifier comment), `routes/process.route.ts` (per-type sum guard, `balance_overflow`→204). Tests: scenarios D/F (exact-bytes, inline D23 comments) + E1–E6 + 11 win validation + 6 concurrency H + finished semantics (3 + 1 inverted) + cross-type + unknown-user + 5 unit win cases.

---

## D40. Rollback action + pre-rollback + G1 in-batch resolution (b5-redux)

Closes the rollback decision set. Scenarios G/I/J implemented; **all spec scenarios A–J ship**. Records the load-bearing revisions to the pre-reset (REFERENCE-ONLY) rollback design.

**Q1 — tx_id for `pre_rollback_pending` and `noop_matched_pre_rollback`.** Both row classes get a **fresh UUID at insert** (`applyTx:true`) — REVISED from the pre-reset patterns.md "tx_id=null" assumption. Spec scenarios I and J unambiguously show non-null `tx_id`s on the wire for these rows. The classifier echoes the stored `tx_id` on replay; without insert-time assignment a replay would return a non-deterministic `tx_id` ([[decisions#D7]] violation). Zero new mechanism — `insertActions` already maps `applyTx:true → randomUUID()`. The DB column stays nullable; **only `rejected` rows (100/201/202) have `tx_id=null`** ([[decisions#D8]] cached rejection). Documented invariant, NOT a CHECK constraint — the service is the guarantor ([[bugs#BUG-8]] pattern).

**Q2 — rollback state machine, canonical check order.** not-found → scope-mismatch(202) → target.type=rollback(201) → target.status≠applied(202) → apply (bet→+target.amount credit, win→−target.amount debit). Order prevents a cross-account state-enumeration oracle ([[decisions#D26]] security pattern). The state machine runs ONLY for NEW verdicts — a replayed rollback is echoed by the classifier and never re-evaluated against its (now-`rolled_back`) target.

**Q3 — pre-rollback noop lookup is scope-matched (OPEN-1).** `findPendingPreRollbacksForActionIds` filters `originalActionId ∈ ids AND userId = envelope.userId AND currency = envelope.currency`. Spec-silent; chosen for [[decisions#D26]]-consistency — a stray pre-rollback in account B must not suppress a legitimate bet in account A (industry-standard wallet isolation). Test `C3_pre_rollback_cross_scope_does_not_noop_foreign_bet` locks it.

**Q4 — rollback classification fuses into the Pass 2 walk (OPEN-2); single widened SELECT (OPEN-4).** bet/win classification stays a pre-pass; rollback target-resolution + state machine move INTO the in-request-order resolution walk (in-batch sibling resolution is order-dependent — a pre-pass cannot know in-batch state). Two in-loop structures: `inBatchTargets` (action_id → effective {type,amount,scope,status}; a NEW bet/win registers as applied; an applied rollback overlays its target as `rolled_back`) and `inBatchPendingClaims` (original_action_ids a same-batch pre-rollback claimed). One widened `findActionsByIds` SELECT = incoming action_ids ∪ rollback original_action_ids (serves classifier AND target resolution); one batched scope-filtered `findPendingPreRollbacksForActionIds` (serves the bet/win noop check AND the rollback D30-item-3 check). +1 SELECT vs b4-redux, batched (not N+1).

**Q5b — anti-abuse (load-bearing).** Pass 1 = Σ over NEW **applied bets** only; rollback credits/debits and matched-noop bets NEVER raise the funding gate. A same-batch rollback-of-bet credit cannot fund a same-batch bet (extends the [[decisions#D21]]-amended "wins never fund bets" invariant to rollback). Pass 2 walks per-action deltas in request order; a rollback-of-win debit can trip the non-negative floor, a credit cannot.

**Q6 — `baseInsert` generalized.** rollback rows: applied → persist the TARGET's amount; pre_pending/rejected → amount NULL; `original_action_id` set on every rollback row (CHECK `chk_rollback_has_original_action_id`). bet/win unchanged. CHECK-safe.

**Q7 — codes 201/202 → HTTP 422.** `RollbackOfRollbackError` (201, "Cannot roll back a rollback action"); `OriginalNotRollbackableError` (202, single GENERIC message "Original action is not in a rollback-able state" for ALL sub-cases — rejected/rolled_back/pre_pending/noop_matched target + cross-scope — no sub-case oracle). Consolidated [[decisions#D5]] grid: 100→400, 103→404, 200/201/202→422, 204→400, 205→415.

**Q8 — extended C4 envelope + partial-success wire signal (OPEN-3).** Precedence: classifier-mismatch/23505 (422/200) ▸ Pass1/Pass2 fail (flatten all NEW → rejected/100, no transactions) ▸ `balance_overflow` (400/204, nothing persisted) ▸ {4a partial-success/success → 200 with all rows | 4b all-NEW-rejected-201/202 (no surviving applied/pending/noop, no REPLAY non-rejected) → 422 with the FIRST rejected row's code, no transactions | 4c all-REPLAY all-rejected → cached rejection echoing the stored code}. New `rollback_rejected` `TxResult` kind carries `code: 201|202`. `partial_success` ≡ `success` on the wire. In a partial-success transactions array a rejected row is `{action_id, tx_id:null}`; per Q1 every non-rejected row has a non-null `tx_id`, so `tx_id:null` uniquely signals "rejected" — spec §2.1 has no `status` field and no partial-rollback scenario, so this is our documented design call.

**D30.5 vs Q8 precedence (reconciled).** Funding/floor failure flattens every NEW verdict to `rejected`/100 **except** matched-noop rows, which persist as `noop_matched_pre_rollback` (a non-event cannot be rejected for insufficient funds — [[decisions#D30]].5, tested by `d30_5_matched_noop_persists_even_when_sibling_bet_fails_funding`). The ONLY exception to D30.5's "survives" is `balance_overflow` (204), which is a pre-write guard that persists **nothing** — parity with the b4-redux E4 test; D30.5 is scoped to funding/floor (code 100), not overflow.

**Q10 — classifier identity tuple is action-type-discriminated.** rollback identity = `(userId, currency, actionType='rollback', originalActionId)` — amount EXCLUDED (server-derived from the target). bet/win identity unchanged (`amount` + `originalActionId === null`). Fixes the b3/b4-redux line `stored.amount === a.amount && stored.originalActionId === null`, which breaks for rollback two ways (undefined wire amount; non-null stored originalActionId).

**Spec-literal addendum ([[decisions#D16]]/[[decisions#D23]]-class).** The spec PDF's G-Response 2 `action_id` and J-Request-1 2nd-rollback `action_id` are transcription artifacts (malformed UUIDs). The authoritative UUIDs are the well-formed ones from the requests; the acceptance tests use those (`acceptance_G/I/J`), asserting `balance` exact-bytes and `tx_id` by UUID regex (server-random — cannot pin exact bytes; identical to scenario C/E).

**Alternatives rejected:** ephemeral on-response tx_id for pending/noop (breaks D7 replay determinism); pure-pre-pass rollback classification (cannot resolve in-batch siblings in request order); per-sub-case 202 messages (cross-account state oracle); a CHECK constraint for tx_id-by-status (service-guaranteed, BUG-8 discipline).

**Decisions touched:** [[decisions#D25]], [[decisions#D26]], [[decisions#D29]], [[decisions#D30]], [[decisions#D31]] — banners reference D40 for the tx_id revision and (D30) the scope-match refinement.

**Implementation:** `schemas/process.ts` (RollbackActionSchema + 3-way Union), `models/action.ts` (RollbackAction, Action union, `rollback_rejected` TxResult), `models/errors.ts` (201/202 + classes), `plugins/error-handler.ts` (201/202→422), `db/actions.repository.ts` (`findPendingPreRollbacksForActionIds` scope-filtered + `markRolledBack`), `services/wallet.service.ts` (Q10 classifier + fused resolution walk + state machine + Pass1/2 + envelope), `routes/process.route.ts` (3-way mapping + `rollback_rejected`/`partial_success`). Tests: A1–A3 acceptance, B1–B8 state machine, C1–C3 cross-scope, D1–D5 pre-rollback, E1–E5 G1 in-batch, F1–F7(+F1b) floor/funding, G1–G5 idempotency, H1–H3 concurrency, I1–I8 validation, J1–J3 envelope, K1–K2 account/finished, L1 mixed three-type (~54 new integration); +20 new `wallet.service.spec.ts` unit cases. Full suite green (absolute count tracked in `test-results.txt`, not pinned here — audit-3/4 raised it past the b5-redux baseline); typecheck/lint clean; no migration (b3-redux migration already complete).

**Alternatives rejected:** new code 206 BALANCE_RANGE_OVERFLOW (crisper but +1 D5-grid/README/error-handler entry; client remediation identical to 204 — surface-minimalism preferred). Route-level post-success balance check (poisons the account — see above).

---

## D41. Docker + seed tooling (phase c)

Closes [[decisions#D15]] (Dockerfile + `app:` compose service deferred until the runtime shape was known). Reviewer-runnable infrastructure: `docker compose up` brings up DB + one-shot migration + API end-to-end; `npm run seed` creates bulk accounts. No action-processing code touched. The phase-c re-brainstorm (Q1–Q10) plus four code-grounded pre-flight findings (F1–F4) govern; this entry records the locked decisions.

**Pre-flight findings (code-verified, load-bearing):**

- **F1 — Alpine is provably safe.** Every prod dependency is pure JavaScript: `@sinclair/typebox`, `drizzle-orm`, `fastify`, `fastify-plugin`, `pg` (pure-JS node-postgres — `pg-native` NOT installed), `pino`. No native/musl bindings in the runtime set. The musl-risk concern applies only to dev tooling (esbuild via `tsx`/`drizzle-kit`, `@biomejs/biome`), which ships prebuilt musl binaries anyway and is dev-only. ⇒ `node:22-alpine` carries zero musl risk for the runtime.
- **F2 — `dotenv` was a `devDependency` but `src/config.ts:1` imports `dotenv/config` unconditionally.** Any `npm ci --omit=dev` image (Bundle 2, or any future prod-minimal build) crashes on boot with `ERR_MODULE_NOT_FOUND: dotenv` (`server.ts` → `await import('./config.js')`). **Fixed in phase c:** `dotenv` moved `devDependencies → dependencies` (`package.json` + `package-lock.json` resynced). Latent bug uncovered by the brainstorm; closed now even though Bundle 1 would not have hit it — a dependency-section correctness fix, not a Bundle-2 enabler.
- **F3 — `scripts/` is excluded from the build; migrate/seed tooling needs devDependencies.** `tsconfig.json` `rootDir:./src`, `include:["src/**/*.ts"]` ⇒ `tsc` compiles only `src/` → `dist/`; `scripts/seed.ts` / `scripts/migrate-test.ts` are never compiled and run via `tsx` (devDep). `npm run db:migrate` = `drizzle-kit` (devDep). A prod-deps-only image cannot run seed or `drizzle-kit migrate`. This is the central tension that **drives the Bundle 1 selection** (Q2 / OPEN-A) — the reviewer also runs tests/runner/benchmark, all devDep-bound.
- **F4 — port topology.** Dev `db` = host **5433**→container 5432 (named volume `pgdata`); test `db_test` = host **5434**→container 5432 (tmpfs). `drizzle.config.ts` default URL hardcodes `localhost:5432` and is overridden by env. **Host-vs-container `DATABASE_URL` split is deliberate:** host shell uses `localhost:5433`; the app/migrate *containers* get `db:5432` from `docker-compose.yml` `environment:` and never read it from `.env`.

**Locked decisions:**

- **Q1 — base image = `node:22-alpine`** (F1; smallest, musl-safe). distroless rejected (no shell — reviewer needs to run seed/migrate/debug); `slim` unnecessary given F1.
- **Q2 / OPEN-A — Bundle 1: single-stage, full-deps image.** One stage: `npm ci` (incl. devDeps) → `npm run build` → `CMD node dist/server.js`. Compiled JS is the runtime artifact (not `tsx` in prod); `tsconfig` `ES2022/NodeNext`, explicit `.js` specifiers ⇒ `node dist/server.js` runs natively. Bundle 1 keeps devDeps so the *same* image serves API (prod deps), migrate (`drizzle-kit`, devDep), and seed (`tsx`, devDep). `NODE_ENV=production` is set in the Dockerfile **after** `npm ci`/build — `npm ci` honours `NODE_ENV=production` by omitting devDeps, which would strip `tsc`/`tsx`/`drizzle-kit` and break build+migrate+seed. **Bundle 2** (multi-stage prod-minimal: builder + `--omit=dev` runtime, compiled migrate/seed entrypoint, programmatic `drizzle-orm` migrator instead of the `drizzle-kit` CLI) is documented in **README "Production roadmap"**, not built — it exceeds the phase-c "minimal change" scope and the reviewer needs devDeps regardless.
- **Q3 — one-shot `migrate` compose service.** `build: .`, `command: npm run db:migrate`, `depends_on: db service_healthy`, `restart:"no"`, healthcheck disabled (one-shot). `app` waits via `depends_on: migrate condition: service_completed_successfully` (and `db service_healthy`). A non-zero migrate exit keeps `app` from starting — fail loud. Rejected: migrate inside the app entrypoint (couples concerns); a documented manual step (reviewer must remember); raw `psql -f` (bypasses the drizzle `__drizzle_migrations` journal — footgun).
- **Q4 — healthcheck via Node global `fetch`** (Node 18+; no `curl`/`wget` in alpine): `HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+(PORT||3000)+'/health')..."`, `--interval=10s --timeout=3s --retries=5 --start-period=10s`. `/health` is unauthenticated and DB-free (`healthRoute` returns `{status:'ok'}`), so the probe is independent of DB readiness. Defined in the Dockerfile (surfaces in `docker compose ps` without redefining in compose).
- **Q5 / OPEN-B — seed defaults.** `scripts/seed.ts` extended (was: acceptance account only) to: `SEED_USERS` (default **10 000**) accounts `seed-user-{i}` (1-indexed, deterministic), currency **USD**, `SEED_BALANCE` (default **1 000 000**); acceptance account `8|USDT|USD`/`USD`/`74322001` **always upserted first** (acceptance scenarios must keep passing). Idempotent default (`ON CONFLICT DO NOTHING`; `.returning()` counts inserted vs skipped); `--fresh` flag `TRUNCATE actions, accounts` first. Chunked multi-row INSERT (1 000/stmt) in one transaction. Fixed balance ⇒ fully deterministic, no RNG / no `--seed` flag needed (≠ the [[decisions#D19]] 1M-round runner-data seeding, which is phase f). Env-configurable (`SEED_USERS`/`SEED_BALANCE`), `--fresh` is the only CLI flag (YAGNI).
- **Q6 — compose surface:** `db` (host 5433, named volume `pgdata`, unchanged), `db_test` (host 5434, tmpfs, unchanged), `migrate` (new, one-shot), `app` (new). App container `DATABASE_URL=postgres://yeet:yeet@db:5432/yeet` (literal, never `${}`-substituted — host `.env` cannot leak in). `HMAC_SECRET=${HMAC_SECRET:-test}`, `PORT` host mapping `${PORT:-3000}:3000` (container always 3000). Default secret `test` = spec §3 example ⇒ zero-config reviewer startup; it is the entire trust boundary ([[decisions#D10]]) — override for any non-trivial deployment (README assumption).
- **Q7 — tests local-only.** `npm test` runs on the host against the compose-managed `db_test` (host 5434, tmpfs); no `test` service in compose (Q7-A). The `migrate` service migrates only the dev `db`; the test DB is applied separately via `npm run db:migrate:test` (host, `DATABASE_URL_TEST`). README "Run tests" documents the sequence.
- **Q8 — `.env.example`.** Committed with the host-vs-container `DATABASE_URL` note + the full var table (required: `NODE_ENV`/`PORT`/`DATABASE_URL`/`HMAC_SECRET` — `config.ts` fails fast; defaulted: `LOG_LEVEL`/pool/body; tooling-only: `DATABASE_URL_TEST`, not read by `config.ts`). **Authored/committed manually by the user** — Claude Code is permission-blocked from reading *and* writing the `.env*` glob; the phase-c retro surfaced the verbatim content for paste. The host-vs-container split (host `localhost:5433`/`5434`; containers `db:5432` via compose) is the load-bearing documentation point.

**Out of phase c (deferred, per [[decisions#D38]] sub-phase plan + Q10):** RTP endpoints → phase e ([[decisions#D37]] scale); game runner → phase f; benchmark methodology → phase f ([[decisions#D19]]); property tests + lock timeout + security audit → phase d; Bundle 2 / TLS / reverse proxy / secrets management → README "Production roadmap" / out of scope for a take-home.

**Alternatives rejected:** Bundle 2 multi-stage prod-minimal in phase c (3 code changes — dotenv move [done anyway], compiled migrate/seed entrypoint colliding with the CLAUDE.md authoritative `src/` layout, programmatic migrator — exceeds "minimal change"; reviewer needs devDeps regardless); distroless (no shell); migrate-in-entrypoint (couples migrate+serve); raw `psql -f` (drizzle journal bypass); a `test` compose service (Q7 keeps tests local); host-`.env`-driven container `DATABASE_URL` (would leak `localhost:5433` into the container network).

**Implementation:** new `Dockerfile`, new `.dockerignore` content; `docker-compose.yml` (+`migrate` +`app`, `db`/`db_test`/`volumes` verbatim); `scripts/seed.ts` (bulk + `--fresh` + summary); `package.json`/`package-lock.json` (F2 dotenv move); `README.md` (Quick start Docker+local, Run tests, Env vars table, Production roadmap, Assumptions extended); `CLAUDE.md` (phase-c checklist items ticked). NOT touched: `.env*` (permission-blocked — manual user step), `src/**`, `test/**`, `drizzle/migrations/**`; no new error codes. Gates: `docker compose build`/`up --wait` clean on a fresh volume (db/db_test healthy, migrate exit 0, app healthy); in-container `/health` 200 + Docker healthcheck green; seed 10001 inserted; HMAC balance lookups `8|USDT|USD→74322001`, `seed-user-1/10000→1000000`; `down -v && up` clean; seed idempotent + `--fresh` verified; typecheck/lint clean; full suite green (count in `test-results.txt`). **Spec-silent note (D16/D23-class):** the *first* `up` migrate failed `42710 "type already exists"` against a **stale pre-phase-c `pgdata` volume** (prior local `db:migrate`, drizzle-journal mismatch) — not a defect; the reviewer's real first run is a clean volume, proven by the `down -v && up` gate.

---

## D42. `actions` array upper bound (maxItems:100) — pre-phase-e audit-3 FIX 10

**Question:** `ProcessEnvelope.actions` was `Type.Array(ActionSchema, { minItems: 1 })` — a lower bound only. Audit 3 surfaced that any batch within `REQUEST_BODY_LIMIT_BYTES` (default 65536) is accepted and processed in a single Postgres transaction with no cap on action count. What is the upper bound, and how is an over-cap request rejected?

**Decision:** Cap at **`maxItems: 100`** → `Type.Array(ActionSchema, { minItems: 1, maxItems: 100 })`. An over-cap array fails Ajv and is rejected with the project's standard validation **HTTP 400** envelope (same path as every other schema rejection — no new error code, no error-handler change). `minItems:1` is unchanged: an empty `actions` array stays a client error (not a balance lookup), per the existing locked behavior ([[decisions#D38]] / `schemas/process.ts` comment).

**Rationale:** A casino aggregator round's batch is realistically 1–10 actions (a round's bets, wins, and any rollbacks). 100 is a generous burst headroom while bounding the worst-case single-transaction size and lock-hold duration on the `FOR UPDATE` account row ([[decisions#D12]]). A schema bound (vs a route-layer count check) keeps the limit declarative, co-located with the rest of the contract, and impossible to bypass.

**Body-limit interaction — CORRECTED (audit-4 M1).** An earlier draft of this rationale claimed "the schema cap trips *before* the Fastify 413 body-limit guard, giving a deterministic validation 400." That is **body-size-dependent, not absolute**. Fastify enforces `bodyLimit` during the raw-body read, *before* the content-type parser / HMAC / schema. At the production limit (`REQUEST_BODY_LIMIT_BYTES` default **65536**, wired at the `server.ts` entrypoint): a batch of small actions (~78 B each) hits the **schema** `maxItems:100` first (~8 KB at 101 actions ≪ 65536 → validation **400**), but a large batch (≈ 840+ typical-size actions, or fewer with large fields) breaches 65536 first and is rejected with a Fastify-default **413** *before* the schema runs. So: **at/below the body limit the schema is the gate (400); above it, 413 trips first.** The 413 body is the Fastify-default envelope (`{statusCode,error,message}`), not `{code,message}` — a [[bugs#BUG-9]]-class inconsistency, accepted today and deferred to phase d (enumerated in `patterns.md` "Structured-envelope discipline"). `maxItems:100` remains load-bearing as a *declarative defense-in-depth* bound: it caps single-transaction size / `FOR UPDATE` hold even for many-tiny-actions payloads that stay well under the body limit (the bypass-via-small-actions vector a body-limit alone cannot close).

**Alternatives rejected:**
- No bound — unbounded transaction size / lock-hold; a single request can monopolize an account row and inflate p99 (the audit-3 finding).
- A route-layer `actions.length` guard with a new error code — duplicates what Ajv already does declaratively; adds an error code for no behavioral gain ([[decisions#D33]]-class reasoning).
- A much larger cap (e.g. 1000) — provides no real-world benefit and widens the worst-case single-transaction / `FOR UPDATE` hold; note ~1000 typical actions also breach the 65536 body limit, so above the limit the 413 (not the schema 400) is the gate regardless of cap (see Body-limit interaction above).

**Implementation:** `src/schemas/process.ts` one-keyword change on `ProcessEnvelope.actions` (+ inline comment). Tests: `test/integration/validation.spec.ts → validation_actions_max_items` exercises the schema gate under Fastify's **1 MB default** bodyLimit (buildApp omits `bodyLimit` there) — at-max 100 succeeds; 101 → 400; 1000 → 400. The **production** boundary (`bodyLimit:65536`) is pinned separately by `test/integration/limits.spec.ts → production_body_limit_boundary` (audit-4 M1): 1000 actions → 413 before parser/HMAC/schema; 101 actions → 400 from the schema. README "Assumptions" extended with the cap. No service/route/error-handler change; no migration.

---

## D43. Pre-phase-e audit cycle (audits 1–4)

**Context.** Before phase e (RTP), the codebase went through four read-only audit turns + four fix turns + one LOW/NIT cleanup turn, the largest substantive change set since b5-redux. Audit-1 (schema/models/money) surfaced a CRITICAL (uppercase-hex UUID → HTTP 500). Audit-2 (service walk/concurrency) surfaced a HIGH (defensive throws inside the tx). Audit-3 (negative paths/coverage) surfaced 2 HIGH + 10 MEDIUM including one *real* service defect (in-batch rollback-of-sibling-rollback misclassified). Audit-4 (HMAC/validation/error-handling/cross-cutting) surfaced 0 CRITICAL/0 HIGH/2 MEDIUM/6 LOW/5 NIT. ~30 items closed; the suite grew by roughly fifty tests across the cycle (live total in `test-results.txt` — *not pinned here*, sub-decision 13). Exactly **one** service-code behavioral defect existed in the cycle (sub-decision 6); everything else was hardening, observability, or doc accuracy. **Partially closes [[decisions#D18]]** — many property-shaped invariants are now locked by example tests (cached-rejection-vs-changed-state, chain-depth rollback, cross-scope isolation); full property-based (fast-check) testing remains deferred to phase d/f per the D18 amendment.

**Load-bearing sub-decisions.**

1. **UUID case-insensitivity normalized at the wire boundary.** RFC 4122 §3 mandates receivers accept any hex case; Postgres canonicalizes the `uuid` type to lowercase, but the service keys its in-memory classifier/in-batch maps by the raw client string. Fix: `.toLowerCase()` `action_id`/`original_action_id` at the single route ingest chokepoint (`process.route.ts`), NOT by tightening the `Uuid` regex (RFC forbids rejecting uppercase). Closes both the 500 and a *silent* face — a mixed-case `original_action_id` was misclassifying its target as `pre_rollback_pending` instead of reversing it.

2. **`pg.Pool` error handler is mandatory.** Spec "the system is never-ending" ⇒ an idle-client error on PG failover/restart/idle-TCP-reset must not crash the process. `pool.on('error')` logs and lets the pool reap/replace the client — never `process.exit`, never rethrow. (`console.error` here is the documented Pino-only exception — `makeDb` is shared by the Fastify plugin and standalone scripts, no structured logger at pool-construction time.)

3. **Pool latency guards.** `connectionTimeoutMillis` + `statement_timeout` bounded (default 5000 ms each, env-configurable, validated `≥1` in `config.ts`). Bounds pool-exhaustion waits and stuck-query cliffs; [[decisions#D19]] p99 alignment. Defaulted in `makeDb` so scripts are protected without threading config.

4. **`schema.ts` is the canonical source for CHECK constraints.** A three-way drift (schema.ts ↔ drizzle snapshot ↔ live DB) was closed: `chk_action_amount_when_bet_win`, `chk_rollback_has_original_action_id`, `chk_amount_non_negative` are declared in `schema.ts` so a future `drizzle-kit generate` regenerates them; the non-negative amount CHECK shipped as a standalone migration (`drizzle/migrations/0001_amount_check.sql`) rather than a hand-edit of `0000_initial.sql`.

5. **No throws inside the tx callback except the 23505 race.** Drizzle rolls the *entire* callback back on any throw — a defensive throw on a rejected/audit row would wipe its INSERT and break [[decisions#D8]] replay history. Two defensive assertions (mismatch-verdict, NEW-missing-from-inserted-set) were relocated *outside* the tx via a `TxCommitted` intermediate (`{kind:'committed', balance, verdicts, insertedRows}`). The tx returns committed state; the transactions-array builder + its invariant assertions run post-commit, so a defensive throw aborts the request (correct → 500) **without** rolling back already-persisted audit/rejection rows. The only in-tx throw remains the cross-account `23505/actions_pkey` race (pg auto-aborts anyway → re-thrown as `IdempotencyConflictError`).

6. **`classifyRollback` registers an applied rollback in `inBatchTargets` under its own `action_id`.** *The only real service-code defect of the cycle.* A batch `[rollback r1→b1(applied), rollback r2→r1]` resolved `r2` as `pre_rollback_pending` instead of **201** — the resolution walk overlaid `r1`'s *target* as `rolled_back` but never registered `r1`'s own `action_id` as an in-batch target, so `r2`'s classifier missed the same-batch `r1` and treated it as not-found. Fix (~13 additive lines): on the applied-rollback branch, also `inBatchTargets.set(a.action_id, {actionType:'rollback', amount:targetAmount, scope, status:'applied'})`. `classifyRollback` then hits the `target.actionType==='rollback'` branch → **201** ("no undo the undo", [[decisions#D29]]) for any same-batch rollback-of-a-rollback, matching the cross-request behavior.

7. **[[decisions#D8]] cached-rejection proven against *changed* state.** The Stripe-pattern invariant (a replayed rejected `action_id` returns the cached rejection, not a re-evaluation) was previously only tested with an unchanged balance — indistinguishable from re-evaluation. A test now tops the balance up between the original rejection and the replay and asserts the *same* rejection is returned. Locks the invariant where it actually matters.

8. **Content-type charset + case support.** `application/json; charset=utf-8` (the most common real-world JSON content-type) and `Application/JSON` (RFC 9110 §8.3 case-insensitive) route to the HMAC `application/json` parser, NOT the `*` 415 catch-all — Fastify's media-type prefix match handles the parameterized/cased form. Locked by tests so a future parser-registration change can't silently 415 every real client (or, worse, bypass HMAC).

9. **`actions` `maxItems:100` — body-limit boundary corrected (re-states [[decisions#D42]]).** D42's "schema cap trips *before* the 413 guard" is **body-size-dependent, not absolute**. Fastify enforces `bodyLimit` during the raw-body read, before parser/HMAC/schema. At the production limit (`REQUEST_BODY_LIMIT_BYTES` default 65536): small-action payloads hit the **schema** `maxItems:100` first (400); large payloads breach the body limit first (Fastify-default **413**). `maxItems:100` remains load-bearing as *declarative defense-in-depth* — it caps single-tx size / `FOR UPDATE` hold even for many-tiny-actions payloads that stay under the body limit (the body limit alone cannot close that vector). Production boundary pinned by `limits.spec.ts → production_body_limit_boundary`.

10. **Unexpected-5xx message scrub.** The error handler's catch-all formerly `reply.send(err)`, echoing `err.message` — raw pg constraint/table names and `internal:` assertion strings reached the client. Now any non-`DomainError`, non-403 error resolving to `≥500` replies with a generic constant message (Fastify-default *shape* preserved, message leak-free); Fastify still logs the real error at `error` level. 4xx Fastify-default passthrough and the `DomainError {code,message}` branch are unchanged. This is an info-leak fix, distinct from (and shipped ahead of) the deferred envelope-shape normalization (sub-decision 14).

11. **Ajv fail-loud parity.** `useDefaults` flipped `true → false`, joining `coerceTypes:false` + `removeAdditional:false` — all three now fail-loud (no silent request mutation). Grep-confirmed no schema declares a JSON-Schema `default`, so the flip is inert today; it prevents a future `default` from masking a missing required field, consistent with the audited rationale of its siblings ([[bugs#BUG-3]]).

12. **HMAC digest is lowercase-only — deliberate asymmetry with `action_id`.** `crypto.createHmac().digest('hex')` always emits lowercase, so an uppercase digest is malformed; the `^[0-9a-f]{64}$` regex rejects it (fail-closed, 403). This is intentionally *unlike* `action_id` (sub-decision 1, RFC-4122-mandated case-insensitive receipt) — no upstream standard requires HMAC digest case-insensitivity. Documented in `lib/hmac.ts` so the asymmetry is not "fixed" by a future reader.

13. **Test counts are not pinned in committed docs.** Absolute counts (212 / 257 / 267 …) live only in `test-results.txt` (gitignored). README / decisions.md / CLAUDE.md use descriptive prose ("spec A–J + negative-path matrix; count in test-results.txt"). Eliminates a recurring maintenance burden and reviewer-facing drift — *this entry obeys its own rule* (the Context paragraph above is deliberately count-free).

14. **Full Fastify-default-envelope surface enumerated.** `patterns.md` "Structured-envelope discipline" now lists every non-`{code,message}` path: schema-validation 400, invalid-JSON 400 ([[bugs#BUG-9]]), body-limit 413, route-miss 404/405, unexpected 5xx (now message-scrubbed per sub-decision 10). The set is one [[bugs#BUG-9]]-class envelope-consistency item deferred to **phase d** as a single normalization pass (decide per-path: convert to `{code,message}` vs. document the Fastify-default as intentional).

15. **Tooling placeholders fail loudly.** `scripts/runner.ts` (a stub from the initial project skeleton) was deleted in audit-1 — it is recreated for real in phase f; until then no `runner` script exists and the README says so (no broken `npm run runner`). `scripts/benchmark.ts` no longer a 0-byte silent-`exit 0`: it `console.error`s a phase-f message and `exit(1)`. No tooling command can be mistaken for "passed".

**Alternatives rejected.**
- Tightening the `Uuid` regex to lowercase-only — RFC 4122 §3 forbids rejecting uppercase on receipt.
- `amount > 0` as an Ajv refinement instead of a DB CHECK — ledger invariants belong at the storage layer (survives any service bug; Ajv already enforces the wire bound `minimum:1`).
- `pool.on('error')` exiting the process — contradicts spec "never-ending".
- A distinct error code for the 5xx scrub — overkill; a generic message at the existing Fastify-default shape is sufficient and the envelope normalization is already tracked (sub-decision 14).
- Pinning absolute test counts in committed docs — a proven drift trap (the cycle started by fixing exactly that).
- A route-level post-success balance check / new code 206 — already rejected in [[decisions#D39]]/[[decisions#D40]]; reaffirmed (poisons the account; surface-minimalism).

**Implementation (commits — fixes are detailed per-commit; D43 only summarizes).**
- `b3ac0e8` audit-1 — uuid normalization, pool resilience, schema CHECK constraints (+ `runner.ts` stub removed).
- `e040982` audit-2 — relocate post-tx assertions via `TxCommitted`, drop dead guards.
- `347331e` audit-3 — negative-path coverage + the in-batch rollback-of-rollback defect (sub-decision 6).
- `0957a2d` audit-3 LOW/NIT — coverage-gap tests + biome `vcs.useIgnoreFile` (dist/ lint).
- `e4f2bfd` audit-4 — 5xx scrubbing, production body-limit tests, game/game_id caps, config pool cross-check, `useDefaults:false`, hmac comment, benchmark stub, fastify-plugin pin.

Files materially touched across the cycle: `routes/process.route.ts` (UUID normalize at ingest), `services/wallet.service.ts` (in-tx throws → `TxCommitted`; `classifyRollback` in-batch self-registration; dead-guard removal), `db/client.ts` (pool error handler + timeouts), `db/schema.ts` (CHECK constraints), `plugins/error-handler.ts` (5xx scrub), `plugins/hmac.ts` (lowercase-hex comment, no behavior change), `schemas/process.ts` (`maxItems:100` + `game`/`game_id` `maxLength`), `server.ts` (`useDefaults:false`), `config.ts` (`loadConfig` export + POOL_MIN≤MAX cross-check), `drizzle/migrations/0001_amount_check.sql` (new), `test/**` (~50 new tests across 13 spec files incl. new `error-handler.spec.ts` + `config.spec.ts`).

---

## D44. RTP report endpoints (phase e design — locks)

**Context.** Spec §2.2 requires per-user and casino-wide RTP over a time window. Phase e implements both. This records the design, locked after a 12-question brainstorm + a self-check (5 SOUND / 4 RECONSIDER / 5 GAP) + user resolution of 3 final ambiguities. **Closes [[decisions#D37]]** (scale strategy: Option A direct aggregate + a new partial covering index `actions_rtp_idx`; partitioning / materialized rollup → production roadmap, the phase-f benchmark is the escalation gate). **Reaffirms [[decisions#D6]]** (rounds rule) and defines the casino variant. No source changed in the D44-recording turn — design only.

**Load-bearing sub-decisions.**

1. **Endpoints (reaffirms [[decisions#D4]]).** `POST /reports/rtp/users`, `POST /reports/rtp/casino`. HMAC is inherited from the global `hmacPlugin` `application/json` content-type parser — zero auth wiring; the `*` 415 catch-all and 403-empty-body contract apply automatically.

2. **Input schemas.** Per-user `{ from, to, currency?, user_ids?, cursor?, limit? }`; casino `{ from, to, currency? }`. TypeBox objects, `additionalProperties:false`, **body-validation only** (a `response` schema would bypass the `stringifyWithBigInt` reply serializer for the bigint sums). `from`/`to` strict regex `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$` — mandatory `T`, mandatory explicit offset (naive timestamps rejected), optional 1–6-digit fractional seconds (PG microsecond precision), no ordinal/week/extended forms. `user_ids: Type.Array(UserId, { maxItems: 100 })` ([[decisions#D42]] parity). `cursor` opaque base64 with bounded `maxLength`, decoded inside try/catch (failure → 400, never 500). `limit: Type.Integer({ minimum:1, maximum:100 })`, default 50. **Dates + filters travel in the body on every request** (Flag 3) — the cursor carries position only (sub-decision 10).

3. **Half-open window `[from, to)`** → `created_at >= $from AND created_at < $to`. Adjacent windows do not double-count boundary rows on sequential reports. With explicit-TZ-required input, `timestamptz` comparison is a pure instant compare — DST / leap-second agnostic.

4. **Max range 90 days, config-driven.** New env `RTP_MAX_RANGE_DAYS` (default 90) in `config.ts` `EnvSchema` (validated `≥1`, same pattern as the pool timeouts). Bounds worst-case query cost; tunable per deployment.

5. **Time-value validation — single error class (Flag 2).** Checks: (a) `new Date(s).getTime()` + `Number.isNaN` **plus a strict calendar-field check** — `assertRealCalendarDate` re-validates the regex-captured year/month/day/time against real calendar limits (leap-year aware), because V8 `new Date()` silently *rolls over* day-overflow (`2026-02-30`→Mar 2, `2026-04-31`→May 1, `2025-02-29`→Mar 1) so the `NaN` guard **alone does not reject them**; (b) `from >= to`; (c) `(to − from) > RTP_MAX_RANGE_DAYS·86400 s`. Any failure → `InvalidTimeRangeError` → HTTP 400 `{ "code": 206, "message": "Invalid time range" }`. One throw site, one class, one generic message — no sub-case oracle ([[decisions#D5]]/[[decisions#D35]] discipline). *Sub-commit-2 correction: the original wording here claimed the `NaN` guard alone catches `2026-02-30` — false in V8; an integration test surfaced it and `assertRealCalendarDate` was added in `rtp.service.ts`. The helper lives in the service and runs as its first step before any DB I/O (functionally route-layer-equivalent — no query cost on bad input); `validateTimeRange` is service-layer, not literally the route handler. D44 §5 corrected post-implementation to record the actual mechanism + location.*

6. **Output.** Per-user row `{ user_id, currency, rounds, total_bet, total_win, rtp, rolled_back_bet_total, rolled_back_win_total }`; casino row = same shape minus `user_id` (one row per currency). Envelope: per-user `{ items, next_cursor: string | null }`; casino `{ items, next_cursor: null }` (envelope parity; casino does not paginate). `rounds`/`total_bet`/`total_win`/`rolled_back_*_total` are bigint on the wire (BigInt serializer → JSON number); the repo maps Drizzle `SUM`/`COUNT` (returned as string|null) → bigint, with SQL `COALESCE(...,0)`. `rtp` is float8 (JSON number), 4 dp, or `null` when the denominator is 0.

7. **`rtp` computed in SQL (not in the service).**
```sql
ROUND(
  COALESCE(SUM(amount) FILTER (WHERE action_type='win' AND status='applied'), 0)
  / NULLIF(SUM(amount) FILTER (WHERE action_type='bet' AND status='applied'), 0),
  4
)::float8 AS rtp
```
`SUM` over a `bigint` column is `numeric` in Postgres, so the division is exact (no bigint→double precision loss for the ratio); `NULLIF` yields the spec's `null`-on-zero for free; one clause replaces two service steps. README §6 "unconventional query, good reason" entry. *Numerator `COALESCE` (sub-commit-2 self-audit correction — this entry originally omitted it): without it a row with applied bets but **zero** applied wins computes `NULL / sum = NULL` → `rtp:null`, but the spec defines `null` only when the **denominator** (applied bets) is zero. `COALESCE(...,0)` makes bets-but-no-wins → `rtp:0.0` (genuine in-window activity, zero return). Added in the sub-commit-1 implementation; the `actions.repository.ts` comment flagged the drift; D44 §7 corrected here post-implementation, parallel to the §5 calendar-guard correction.*

8. **Rounds (reaffirms [[decisions#D6]]/T8).** Per-user `COUNT(DISTINCT game_id) FILTER (WHERE action_type='bet' AND status='applied')` in-window. Casino `COUNT(DISTINCT (user_id, game_id)) FILTER (WHERE action_type='bet' AND status='applied')` in-window — the `(user_id, game_id)` tuple is reuse-safe (`game_id` is opaque text) and equals the sum of per-user rounds by definition.

9. **Rolled-back tracking.** The window keys on the **original bet/win row's `created_at`** — `markRolledBack` flips `status` only, never `created_at` (verified in `actions.repository.ts`). `rolled_back_bet_total = SUM(amount) FILTER (WHERE action_type='bet' AND status='rolled_back')` in-window; likewise `rolled_back_win_total` for `win`. `action_type='rollback'` rows are excluded from **both** `total_*` and `rolled_back_*_total` (their `action_type` is neither `bet` nor `win`) → no double-count. `pre_rollback_pending` / `noop_matched_pre_rollback` rows are excluded (status ∉ {applied, rolled_back}; pending `amount` is NULL anyway).

10. **Pagination — cursor is POSITION ONLY (Flag 1, supersedes the C3 brainstorm wording).** Keyset cursor on the `(user_id, currency)` tuple — the natural `GROUP BY`/`ORDER BY` shape and the unique result key (duplicate/skip-safe). Cursor format: opaque base64-encoded JSON `{ "u": "<user_id>", "c": "<currency>" }`; server-controlled, client-opaque. Predicate: `WHERE (user_id, currency) > ($cu, $cc) AND created_at >= $from AND created_at < $to [AND currency = $currency] [AND user_id = ANY($user_ids)]`. `limit` max 100 / default 50. Sequential only (next-page); no skip-to-page-N (incompatible with keyset at billion-row scale — [[decisions#D19]]). Industry-standard: Stripe / GitHub / AWS / GraphQL-Relay all encode position, filters travel per request.

11. **Cross-page consistency.** Consistent within a page, **not** transactional across pages — concurrent writes between page N and N+1 may surface on N+1 if they fall after the cursor position. Documented in README + patterns.md. Production roadmap: snapshot-isolated pagination (REPEATABLE READ across pages, or a snapshot id in the cursor).

12. **Error code 206 INVALID_TIME_RANGE → HTTP 400.** New `InvalidTimeRangeError` (`src/models/errors.ts`), `ErrorCode.INVALID_TIME_RANGE = 206`; the `httpStatusForCode` exhaustive `switch`/`never` guard compile-forces the mapping. Consolidated [[decisions#D5]] grid (post-D44): 100→400, 103→404, 200→422, 201→422, 202→422, 204→400, 205→415, **206→400** [NEW] (203 retired — [[decisions#D38]]).

13. **Index strategy — Option A + new partial index (closes [[decisions#D37]]).** Direct single-pass FILTERed aggregate; **no rollup table, no materialized view**. New phase-e partial covering index, **column order locked**:
```sql
CREATE INDEX actions_rtp_idx ON actions (user_id, currency, created_at)
  INCLUDE (action_type, status, amount, game_id)
  WHERE status IN ('applied','rolled_back') AND action_type IN ('bet','win');
```
Leads with the keyset/`GROUP BY` tuple (no sort step); `created_at` filtered per tuple; the partial predicate prunes `pre_rollback_pending` / `noop_matched_pre_rollback` / `action_type='rollback'` rows; `INCLUDE` covers the aggregate payload (cuts heap traffic). `COUNT(DISTINCT game_id)` still needs a per-group hash/sort — the irreducible cost the phase-f benchmark gates. The existing `actions_action_type_status_created_idx` is leading-column-only (not covering for this query) — superseded for RTP; keep-or-drop decided by phase-f. The casino query is an inherently full in-window aggregate (no seek path) — conscious phase-f deferral. D37 escalation if phase-f misses p99 < 200ms ([[decisions#D19]]): `created_at`-range partitioning (monthly) and/or a `rtp_*_summary` rollup — production roadmap, not built.

14. **File layout (honors the authoritative CLAUDE.md layout).** New: `routes/rtp-users.route.ts`, `routes/rtp-casino.route.ts`, `services/rtp.service.ts`, `schemas/rtp.ts`, `drizzle/migrations/0002_rtp_index.sql`. **Extended, no new file**: `db/actions.repository.ts` gains `findRtpByUser` + `findRtpCasino` — RTP reads the `actions` table, so the one-file-per-table layer rule keeps it there; a `db/rtp.repository.ts` is **rejected** (not in the authoritative layout, violates one-file-per-table). Tests: `test/integration/rtp.spec.ts`, `test/unit/services/rtp.service.spec.ts`, new `test/fixtures/seedActions.ts`.

15. **`seedActions` fixture contract.** Explicit `createdAt` per row (not `now()`); all 5 statuses; cross-user / cross-currency rows in one call; chunked bulk insert (~1000, `seed.ts` pattern); auto-generates valid UUID `action_id`s if absent; FK-safe (caller seeds parent `accounts`; fixture fails fast otherwise); CHECK-satisfying (`chk_action_amount_when_bet_win`, `chk_rollback_has_original_action_id`, `chk_amount_non_negative`).

16. **Omit absent users (self-check P6 / C4).** `user_ids=[X]` with no in-window activity → X omitted (natural `GROUP BY`); no synthesized zero-row. README assumption.

17. **Currency case-sensitive (self-check P8 / C5).** No normalization — parity with `/process` (which does not normalize currency either). Spec uses `USD` consistently. README: "send currency exactly as stored."

18. **No caching / no idempotency.** RTP endpoints are reads — no `action_id`, no replay cache. ETag / `Cache-Control` documented as production roadmap, not implemented.

**Alternatives rejected.**
- Inclusive `[from, to]` window — double-counts boundary rows on sequential window queries.
- No max-range cap — unbounded query cost / DoS vector.
- Plain schema-400 for `from>=to` / over-cap — less precise than a domain code ([[decisions#D5]]/[[decisions#D34]]/[[decisions#D35]] discipline).
- Global `COUNT(DISTINCT game_id)` for casino — under-counts a `game_id` reused across users.
- Pre-aggregated `rtp_*_summary` rollup / materialized view now — premature; D37 escalation only if the phase-f benchmark fails.
- `src/db/rtp.repository.ts` — violates one-file-per-table (CLAUDE.md authoritative layout).
- `response` schema for RTP rows — bypasses `stringifyWithBigInt` for the bigint sums.
- **Cursor encoding `(from, to, user_id, currency)`** (the C3 brainstorm lean) — deviates from the industry standard (Stripe/GitHub/AWS/GraphQL-Relay encode position only); §2.2 lists `from`/`to` as per-request input. Rejected for a position-only cursor + filters-in-body-every-request.
- Offset/limit pagination — degrades at depth; not viable at billion-row scale ([[decisions#D19]]).
- `rtp` in the service via `Number(win)/Number(bet)` — precision loss + a two-step null check; SQL `ROUND`/`NULLIF` strictly better.
- Synthesized zero-rows for requested-but-inactive users — adds an `accounts` join; spec-silent; omission is the natural SQL behavior.
- Currency `toUpperCase` normalization at ingest — drift from `/process`; surprising cross-endpoint case-sensitivity discrepancy.

**Test strategy.** Spec-shaped per-user + casino correctness matrix (exact sums/rtp/rounds on seeded data; rolled-back excluded from `total_*` and surfaced in `rolled_back_*_total`; half-open boundary — at `from` included, at `to` excluded; empty window → `items:[]`; denominator-zero → `rtp:null`) plus filter / pagination / negative paths (currency case-sensitive + lowercase-vs-uppercase miss; `user_ids`; `user_ids`+cursor combined; cursor round-trip + page stitching; omitted requested-but-inactive user; cross-page concurrency semantics; casino multi-currency isolation — USD must not leak into a EUR row; near-`MAX_SAFE` in-range sum serialization) and the error matrix (`from>=to` / over-cap / impossible date → 400/206; malformed ISO → 400 schema; malformed cursor → 400 not 500; `limit>100` / `user_ids>100` → 400 schema; HMAC fail → 403, mostly inherited). Unit: cursor encode/decode round-trip + tamper, the route-layer time-value helper, repo string|null→bigint mapping. Absolute count tracked in `test-results.txt` only ([[decisions#D43]] sub-decision 13 — committed docs stay count-free). Isolated seeded users per patterns.md "Test user isolation".

**Implementation (4 sequenced sub-commits — design only this turn).**
1. `schemas/rtp.ts` + `ErrorCode 206` + `InvalidTimeRangeError` + `httpStatusForCode` mapping + `config.ts RTP_MAX_RANGE_DAYS` + `actions.repository.ts` `findRtpByUser`/`findRtpCasino` + `rtp.service.ts` (cursor codec, time-value helper, repo wiring) + unit tests.
2. `POST /reports/rtp/users` + route-layer 206 throws + per-user integration tests.
3. `POST /reports/rtp/casino` + casino integration tests.
4. `drizzle/migrations/0002_rtp_index.sql` + `schema.ts` `actions_rtp_idx` + pagination/boundary/edge tests + `seedActions` fixture + README (API design, D6 rounds rule, the SQL-`rtp` "unconventional query" note, assumptions, limitations, roadmap).

**Decisions touched.** [[decisions#D4]] (reaffirmed) · [[decisions#D5]] (grid +206→400) · [[decisions#D6]] (reaffirmed; casino variant) · [[decisions#D7]]/[[decisions#D8]] (N/A — reads) · [[decisions#D17]]/[[decisions#D24]] (HMAC auto-inherited) · [[decisions#D19]] (phase-f p99<200ms gate) · [[decisions#D26]] (cross-currency scope — reaffirmed via case-sensitive currency) · [[decisions#D37]] (**closed** — Option A + `actions_rtp_idx`; rollup as documented escalation) · [[decisions#D39]] (per-request balance overflow — orthogonal to the window-SUM limitation) · [[decisions#D42]] (`maxItems` cap — `user_ids` parity) · [[decisions#D43]] (Ajv fail-loud, `useDefaults:false` — RTP schemas inherit; the count-free-committed-docs rule is obeyed here).

**Decisions touched (reaffirmed/extended — none of D1–D42 altered by D43):** [[decisions#D7]] (UUID global uniqueness — normalization is a wire-boundary transform, uniqueness invariant unaffected); [[decisions#D8]] (Stripe cached-rejection — now locked by a changed-state replay test); [[decisions#D17]] (HMAC in contentTypeParser — reaffirmed; charset proven); [[decisions#D24]] (HMAC-bypass closure — proven across more content-types/charset); [[decisions#D29]] (terminal rollback "no undo the undo" — extended to chain depth ≥3 and same-batch siblings); [[decisions#D30]]/D30.5 (pre-rollback + matched-noop survives funding fail — reaffirmed); [[decisions#D38]]/[[decisions#D40]] (rollback decision set — extended to in-batch rollback-of-rollback); [[decisions#D41]] (Docker — F2 `dotenv` move reaffirmed); [[decisions#D42]] (maxItems:100 — body-limit boundary corrected, sub-decision 9). Closes [[decisions#D18]] partially (example-locked invariants; fast-check still phase d/f).

---

## D45. Game runner + benchmark (phase f design — locks)

**Context.** Spec §5.2 (RTP game runner — random rounds, ~95% global RTP, ±1% tolerance) and §7 (performance + methodology) require two distinct phase-f deliverables: (1) a game runner that random-simulates rounds and validates RTP convergence against the report endpoints; (2) an autocannon benchmark validating the [[decisions#D19]] perf gates. Locked after a 12-question brainstorm + a self-check that **hand-verified the payout math, the runner concurrency model, and the benchmark methodology**. The self-check caught **4 load-bearing gaps** — benchmark pre-signed-pool wraparound, integration-test statistical flakiness, seed:bench realism, weak per-user verification — all resolved here on the recommended options; 6 minor fixes folded in. No source changed in the D45-recording turn — design only. Implementation ships in **2 sub-commits (f1 runner, f2 benchmark+seed:bench)**.

**Load-bearing sub-decisions.**

1. **Runner shape (Q1).** New `scripts/runner.ts` (recreates the scaffold deleted in audit-1 cleanup). Invocation `npm run runner -- --users N --rounds-per-user N --concurrency N --base-url URL --seed N`. **HTTP transport** via Node-22 global `fetch` against `--base-url` (default `http://localhost:3000`) — exercises the full stack incl. HMAC; DB-direct rejected. Signs each request with `src/lib/hmac.ts` `computeHmacHex` over the **exact serialized body bytes** sent (sign-once, send-that-buffer). Defaults 1000 users × 1000 rounds (1M total → ±0.44% global headroom under the ±1% gate, per the §2 hand-verification).

2. **Convergence model (Q2) — 5-tier slot table.** Per-round outcome drawn from a weighted table; `win amount = m × bet`.

   | Outcome | p | m | p·m |
   |---|---|---|---|
   | Loss | 0.600 | 0.000 | 0.000 |
   | Small | 0.300 | 1.000 | 0.300 |
   | Medium | 0.070 | 5.000 | 0.350 |
   | Large | 0.025 | 8.000 | 0.200 |
   | Jackpot | 0.005 | 20.000 | 0.100 |
   | **Σ** | **1.000** | | **0.950** |

   `E[m]=0.950` (target 0.95 exact). `σ² = E[m²]−E[m]² = 5.650 − 0.9025 = 4.7475`; `σ = 2.179`. `SE(N=1M) = σ/√N = 0.218%`; `±2σ CI = ±0.44%`; `P(run outside ±1%) ≈ 4×10⁻⁶` (z≈4.59; Berry-Esseen-checked for the right-tailed jackpot — the deep-tail CDF error stays ≪10⁻⁴). With fixed bet, `RTP = ΣmᵢB/NB = Σmᵢ/N` = the sample mean of `m`, so the simple SE is exact. **Round shape:** loss = single `bet` action; win = `bet`+`win` in the same request; both `finished:true`, **unique `game_id` per round** ([[decisions#D6]]/[[decisions#D44]] §8 — `rounds=COUNT(DISTINCT game_id)`); no rollbacks (spec §5.2 explicit). **Not** the spec-forbidden "always win 95%" rule — a multi-tier weighted random model with realistic slot variance. **Coupling note:** the ±0.44% headroom holds *because* §3 locks a fixed bet; a future `--random-bet` makes RTP a ratio estimator (delta-method variance) and invalidates the simple SE — flagged so the assumption is not silently broken. **Integer-multiplier note:** all `m × 100 ∈ {0,100,500,800,2000}` → no win-amount rounding drift; a future fractional multiplier needs a documented rounding policy.

3. **Runner configuration (Q3).** `--users` (1000), `--rounds-per-user` (1000), `--bet` fixed **100 USD** (not configurable in v1 — keeps the RTP estimator exact and the SE math simple), `--concurrency` (**default = `DATABASE_POOL_MAX`, currently 20**), `--base-url` (`http://localhost:3000`), `--seed` (default entropy-seeded, **logged so any run is replayable**; explicit `--seed` pins determinism). Rounds **serial within a user**, **bounded parallel across users**. Pre-seeding: reuses `npm run seed` accounts (`seed-user-{i}`); a pre-flight balance lookup aborts with non-zero exit if any driven user is unseeded. **Concurrency↔pool coupling:** the runner is a *correctness* tool, not a throughput tool — default concurrency = pool max prevents connection-acquire waits; exceeding pool max risks `DATABASE_CONNECTION_TIMEOUT_MS` (5000ms) firing → 500s → skewed RTP. Documented in README. **Wall-time:** ≈ `(rounds × p50_latency) / concurrency` (~4 min @ 5ms p50 / 20-way; ~17 min @ 20ms) — documented so a slow run is not mistaken for a hang. **Failure mode:** any non-2xx from `/process` aborts with non-zero exit + diagnostic; **no retries** (a correctness harness, not a resilience tester; pre-flight already covers 103/unseeded).

4. **Runner output + verification (Q4 + self-check concern 9 — strengthened).** Capture `from` (ISO, before first request) and `to` (ISO, after last); `new Date().toISOString()` → `…Z` satisfies the D44 explicit-offset regex. Then call `/reports/rtp/casino` once and page `/reports/rtp/users` via `next_cursor` until exhausted. **Verification (exact invariants + soft band):** FAIL if returned-user-count ≠ driven-count (missing user = data-loss bug); FAIL if any `row.rounds ≠ rounds_per_user` (balance never depletes per §2 math → every bet is `applied`, so rounds is exact, not just `>0`); FAIL if `|global_rtp − 0.95| > 0.01` (spec ±1% gate); FAIL if empirical per-user RTP std ∉ `[σ/√n / 2, σ/√n × 2]` (CLT band — catches aggregation bugs); FLAG (not fail) users beyond `±3σ_user` (~0.3% expected, ~3 per 1000); report mean/std/quartiles of per-user RTP. Exit 0 iff all FAIL checks pass. This meets spec §5.2 **"verify"** beyond a stats dump — exact mechanical invariants the runner can assert because it controls the simulation.

5. **Benchmark shape (Q5 + self-check concern 7 — load-bearing fix).** `scripts/benchmark.ts` replaces the audit-4 N3 exit-1 stub. autocannon, [[decisions#D19]] methodology verbatim: **100 connections, 30s warmup (discarded), 60s measure**. 5 scenarios: (1) `/process` write path, fresh action_ids; (2) `/process` bet+win; (3) `/process` idempotency replay (cached path — a **separate** reported metric); (4) `/reports/rtp/users` paged; (5) `/reports/rtp/casino`. **Concern-7 resolution — large pre-signed pool:** a 5s calibration probe discovers `maxRps`; pool size = `ceil(maxRps × 90s × 1.3 safety)` unique-action_id signed bodies (~256B each; ~64MB at 3000 rps — feasible). autocannon cycles the pool; it **never wraps within warmup+measure** → every scenario-1 request is a real write. Rationale: autocannon cannot HMAC-sign on the fly (body mutation → 403), so a finite cycled pool that wraps would serve the [[decisions#D8]] idempotency-cached path on later passes — inflating throughput, deflating p99, and **corrupting the D19 gate**. Pre-sign-enough is the only valid path; documented in the methodology section.

6. **Benchmark seed (Q6/Q10 + self-check concern 8 — load-bearing fix).** `scripts/seed-bench.ts` (file vs. `seed.ts` extension decided at implementation), `npm run seed:bench`. **Concern-8 resolution — self-seed + realistic:** seeds parent accounts FK-safe first (reuses seed.ts logic), then chunked bulk-inserts `actions` with: **~1 distinct `game_id` per round** (exercises the per-group `COUNT(DISTINCT)` hash/sort — the irreducible cost [[decisions#D44]] §13 deferred *to this benchmark*); `created_at` spread across a configurable day-span ≤ `RTP_MAX_RANGE_DAYS` (real `actions_rtp_idx` range scan, not a 1-second clump); a status mix incl. `applied` + `rolled_back` + the excluded statuses (`rejected`/`pre_rollback_pending`/`noop_matched_pre_rollback`) so the **partial-index predicate actually prunes**; all three DB CHECKs satisfied via the [[decisions#D44]] §15 `seedActions` in-process guard pattern. Chunked (~1000, seed.ts parity). [[decisions#D19]] target 1M×1K < 5min → **bypasses the wallet service** for speed; the bypass is documented in README (correctness is covered by the suite + the runner).

7. **Benchmark output (Q7 + self-check concern 10).** Console live progress + final per-scenario table (p50/p90/p99/p99.9, rps, non-2xx). Committed `scripts/benchmark-results.md` (reviewer-visible) + embedded in README "Performance". On-demand, **not CI**. **BORDERLINE band:** a result within ~+10% of a D19 target → non-zero exit + message "borderline, re-run before invoking the §9 decision tree" — separates the mechanical exit code from interpretive judgment.

8. **Methodology documentation (Q8).** README "Performance methodology": hardware, tool versions (autocannon/Node/Postgres), data state (rows seeded + day-spread), 30s/60s split rationale, 100-connection rationale, the pre-signed-pool limitation (HMAC overhead not in the measured path), and a "How to reproduce" block (commands + expected wall-time).

9. **Miss policy (Q9 — precise decision tree).** D19 *targets*: `/process` p99 < **100ms** / ≥3000 rps; RTP p99 < **200ms**. The 200ms `/process` line below is the **2×-target defect-escalation threshold, NOT the pass bar** — phrased distinctly so a future reader does not conflate them.

   | Result | Action |
   |---|---|
   | All within D19 targets | Record, close phase f |
   | `/process` p99 ∈ (100ms, 110ms] | BORDERLINE — re-run before judgment |
   | `/process` p99 ≥ 110ms OR rps < 2000 | FIX (likely defect) |
   | RTP p99 ∈ (200ms, 220ms] | BORDERLINE — re-run before judgment |
   | RTP p99 ∈ (220ms, ~300ms] | DOCUMENT — small gap; production-roadmap entry |
   | RTP p99 ∈ (300ms, ~500ms) | DOCUMENT with a stronger phase-f wrap-up note |
   | RTP p99 ≥ 500ms | BUILD escalation — partitioning / materialized rollup ([[decisions#D37]]/[[decisions#D44]] §13) |

10. **Test strategy (Q11 + self-check concern 5 — load-bearing fix).** **Unit:** payout math asserts `Σp = 1.000` and `Σ(p·m) = 0.950` exactly; the seeded-PRNG outcome selector yields a deterministic expected sequence; the signed-body shaper produces a correct HMAC for known input. **Integration (small-scale, `--seed` pinned):** 10 users × 200 rounds with a pinned `--seed`, ephemeral server + test DB, run runner → call both RTP endpoints → assert RTP within a deterministic narrow band, pagination round-trip, per-user invariants (count == driven, rounds == rounds_per_user). **Concern-5 resolution:** the pinned seed eliminates the ~4% chance-fail (`SE(2000)=4.87%` against ±10% ≈ 2σ) and makes runs reproducible. The benchmark itself is not unit-tested — the metrics *are* the test (spec §7).

11. **File layout + sub-phase split (Q12).** **f1 — runner:** `scripts/runner.ts` (new — was deleted in audit-1), math unit tests + small-scale integration test, `npm run runner` in `package.json`, README runner section. **f2 — benchmark:** `scripts/seed-bench.ts` (or a `seed.ts` extension), `scripts/benchmark.ts` (replaces the N3 stub), committed `scripts/benchmark-results.md`, `npm run seed:bench` + `npm run benchmark` scripts, README Performance + methodology. `autocannon` already a devDependency (8.0.0, exact-pinned per audit-4 N4 — no add needed). 2 sub-commits (3-way split rejected — seed:bench exists only for the benchmark).

**Alternatives rejected.**
- 2-outcome payout (50/50 @ 1.9×) — too close to the spec-forbidden "trivial 95%" rule despite technically being "random with variance."
- DB-direct runner — bypasses the full stack incl. HMAC; spec implies "calls the endpoint."
- Runner-generated seed:bench data — minutes+ slow; duplicates write-scenario 1.
- Cycled finite body pool that wraps — measures the [[decisions#D8]] cached-replay path on later passes; corrupts the D19 gate.
- ±10% statistical tolerance for the integration test without a pinned seed — ~4% flakiness; `--seed` eliminates it.
- Per-user "report only" verification — under-delivers spec §5.2 "verify"; exact invariants are strictly stronger.
- Always-fix on any benchmark miss — scope creep on small gaps. Always-document on any miss — hides real defects. (The §9 tree threads both.)
- 3 sub-commits (runner / seed-bench / benchmark) — artificial; seed-bench exists only for the benchmark.
- Global `COUNT(DISTINCT game_id)` for the casino seed:bench shape — under-tests vs. [[decisions#D44]] §8's `(user_id, game_id)` tuple.
- `--random-bet` in v1 — breaks the simple-SE math; not needed for spec compliance.

**Test strategy.** Unit: math invariants (`Σp`, `Σpm`), deterministic seeded outcome selector, signed-body shaping. Integration: small-scale deterministic (`--seed`-pinned) runner end-to-end, RTP within a narrow seed-pinned band, per-user exact invariants, pagination round-trip. Benchmark: metrics are the test; recorded in `benchmark-results.md`. Absolute counts tracked in `test-results.txt` only ([[decisions#D43]] sub-decision 13 — committed docs stay count-free).

**Implementation (2 sequenced sub-commits — design only this turn).**
1. **f1 — Game runner:** `scripts/runner.ts` + math unit tests + small-scale `--seed`-pinned integration test + `npm run runner` + README runner section.
2. **f2 — Benchmark + seed:bench:** `scripts/seed-bench.ts` + `scripts/benchmark.ts` (replaces the N3 stub) + committed `scripts/benchmark-results.md` + `npm run seed:bench`/`npm run benchmark` + README Performance/methodology.

**Decisions touched.** [[decisions#D6]] (rounds rule — runner emits a unique `game_id` per round to match) · [[decisions#D8]] (idempotency cache — benchmark scenario 3 measures it; scenario 1 avoids it via pool sizing) · [[decisions#D17]]/[[decisions#D24]] (HMAC — runner reuses `computeHmacHex`; the pool pre-signs each unique body) · [[decisions#D19]] (perf targets — the locked benchmark methodology validates these; §9 is the miss tree) · [[decisions#D37]]/[[decisions#D44]] §13 (partitioning/rollup escalation — **gated by the RTP benchmark outcome** per the §9 tree) · [[decisions#D18]] (property tests — **partially closed**: `--seed` reproducibility lands; full fast-check still phase d) · [[decisions#D42]] (maxItems — runner respects body limits; bench bodies are realistic-small) · [[decisions#D43]] (Ajv fail-loud, count-free committed docs — obeyed here) · [[decisions#D44]] §15 (the `seedActions` fixture pattern — `seed-bench.ts` reuses its shape).

**§5 AMENDMENT (f2 implementation, user-approved).** The locked pre-signed-pool resolution **rests on a false premise** and **OOM'd in practice** — discovered while implementing f2. (1) The premise "autocannon cannot HMAC-sign on the fly" is **false**: autocannon's per-request `setupRequest(req)` hook runs in-process and can compute the HMAC per request. (2) The pre-signed pool **exhausts the JS heap**: autocannon constructs the *entire* `requests` array's buffers in **every** connection's `RequestIterator` *before* `setupClient` swaps the per-connection slice, so a calibrated 144,612-entry pool × 100 connections → V8 "JavaScript heap out of memory" (reproduced: scenario-1 `maxRps≈1854 → pool=144612` → crash). (3) Faithfully implemented, warmup and measure would also need *separate* pools (a shared pool replays warmup's applied ids during measure), doubling the memory. **Resolution (user-selected via decision picker): sign-on-the-fly.** Write scenarios use `requests:[{ setupRequest }]` that builds a fresh unique body + HMAC per request → **O(1) memory, no pool, no calibration** (its sole purpose was pool sizing — removed), and **every request is a guaranteed-unique real write** so warmup can never replay-contaminate measure (strictly *better* on the concern-7 goal than the pre-signed pool). **Trade-off, documented:** per-request SHA-256 (~220 B, sub-µs) is now *inside* the measured path — negligible vs a Postgres tx, and arguably more honest (real per-request work). The §5 "Concern-7 resolution / large pre-signed pool" text above is **superseded** by this amendment; §5's *goal* (every write-scenario request is a real write, not a D8 cached replay) is **better met**. RTP scenarios (reads, idempotent) use a single fixed signed body; replay scenario re-sends 2000 pre-applied bodies (the D8 cached path — intended). Shipped in f2.

---

## D46. RTP read-scale architecture — scheduled worker rollup (DESIGN LOCKED; implementation deferred)

**Context.** The phase-f benchmark (D45 §5, f2) **fired the [[decisions#D37]]/[[decisions#D44]] §13 escalation gate as designed**: at 2M `actions` rows the **indexed per-user-with-`user_ids` path is 1.4 ms (PASS)**, but the **inherently seek-less full-window aggregates** miss D19's RTP p99 < 200 ms — per-user *unfiltered* first page ≈ 525 ms, casino ≈ 346 ms (7-day) / 1726 ms (30-day, single-query) / 9463 ms + statement_timeout kills (100-conn load). `EXPLAIN` confirms a full scan/aggregate of the window — exactly the limitation D44 §13 consciously deferred to this gate. The schema + `actions_rtp_idx` are sound; only the unbounded aggregate is the gap. Locked after a **5-round design brainstorm** (rollup vs replica vs partitioning vs TimescaleDB vs in-band; cross-day rollback; the `COUNT(DISTINCT game_id)` non-additivity proof; the round-entity resolution).

**Decision (LOCKED — implementation lands in a fresh session, NOT in f2).**

1. **Totals** (`total_bet`/`total_win`/`rolled_back_*`) — additive, exactly rollup-able. Maintained by a **scheduled single-writer worker** into `rtp_user_daily(user_id,currency,day,…)` **and** `rtp_casino_daily(currency,day,…)`. The single-writer worker is the *only* design that can maintain the per-`(currency,day)` casino row **without a global write-path hot row** (in-band cannot — C3/C4) → casino read becomes **O(days)**, < 200 ms at billions of rows. Cross-day rollback = the worker buckets the delta by `date(target.created_at)` (D44 §9). Watermark = **statement_timeout-bounded `created_at` cutoff** (no sequential id — `action_id` is a uuid; the bound closes the commit-visibility skew). Read = rollup(interior full days) + raw(≤2 partial edge days) + raw(recency since cutoff). Up-to-refresh staleness (≤ 1–2 min) is **invisible to API consumers** (overlay makes every read exact).
2. **`rounds`** — `COUNT(DISTINCT game_id)` over a window is **mathematically non-additive** (proven across brainstorm rounds 3–5; min/max-overlap and day-additive both diverge). Resolution: a **round-entity table `rtp_round(user_id,currency,game_id, round_started_at, applied_bet_refcount, PK(user_id,currency,game_id))`**, **maintained in-band** (one PK upsert under the existing per-`(user,currency)` `FOR UPDATE` — no new global lock, ~12 ops/s sustained), partitioned by `round_started_at` (monthly). The PK **eliminates the DISTINCT** → `rounds` becomes an **additive `COUNT(*)`** the worker rolls into `rtp_*_daily.rounds` (O(days)). In-band → **exact real-time `rounds`** (serves the §5.2 runner with no overlay). **Exactness:** exact for **100 % of legitimate / spec / acceptance / runner / benchmark / normal play**; the *only* divergence from raw `COUNT(DISTINCT game_id)` is under **cross-day/cross-round `game_id` reuse** — the **already-documented `d1_cross_round_exploit` known gap** — where the round-entity gives a clean, positive, **§6-documentable definition** ("a round = a distinct `(user,currency,game_id)`, counted once at its first applied bet, surviving iff ≥ 1 applied bet remains") rather than an approximation error. No scalable design can be bit-exact here (irreducible).
3. **Runner** (§5.2) reads RTP via `user_ids`-batched (≤ 100) queries → the 1.4 ms indexed path + in-band-exact `rounds` → read-after-write exact, bypasses rollup/overlay.
4. **Native monthly partitioning of `actions`** by `created_at` = the complementary production add (bounds per-partition index at billions; keeps the 1.4 ms path + ≤2-day edge overlay cheap forever). Stock PG; no compose change.

**Constraints met:** C1 (casino O(days), per-user indexed/rollup < 200 ms) · C2 (in-band `rtp_round` exact real-time; totals via `user_ids` raw for the runner) · C3 (worker async — `/process` hot path untouched; the one `rtp_round` upsert is under the existing lock — re-benchmark to confirm) · C4 (no new global lock; casino via single-writer worker, not in-band) · C5 (stock PG, native partitioning, ≤ 1 in-process worker — no compose change) · C6 (exact for all legitimate behaviour; sole residual = the documented cross-round-reuse gap, reconciliation-test-pinned + §6-defined).

**Alternatives rejected:** read replica (does not reduce aggregate cost — orthogonal) · native partitioning *alone* (constant-factor, not algorithmic) · TimescaleDB continuous aggregates (probabilistic HLL `rounds` — worse for a wallet; async refresh stales cross-day rollback corrections; DB/extension swap optics) · in-band totals rollup (cannot maintain casino-daily without a global hot row → C3/C4) · event-log / day-additive / min-max `rtp_round` (relocate or diverge on the non-additive `rounds`).

### D46 — implementation amendment (post-implementation correction, parallel to the D44 §5 style)

**Status: SHIPPED (phase f 3/3). Implemented + reviewed + re-benchmarked.** This amendment records, factually, where the implementation deliberately deviated from the design wording above and what the re-benchmark proved. The design intent (casino → O(days), exact reads, off the hot path, residual confined to the documented cross-round-reuse gap) is met; the *mechanism* differs from the locked text in the points below.

1. **Rounds maintenance = recompute-per-affected-day (in fact recompute-OVERWRITE of ALL metrics, not additive).** A deliberate, controller-locked deviation from §1's "additive totals" wording. The worker stages every affected `(user,currency,UTC-day)` cell (every row born in the refresh window UNION every rollback's *target* day — the cross-day-rollback re-touch, D44 §9) and **recomputes the whole cell from `actions` ground truth**, then `INSERT … ON CONFLICT DO UPDATE` overwriting `total_*`/`rounds`/`rolled_back_*`. Rationale: (a) `rounds = COUNT(DISTINCT game_id)` is non-additive (§2) → recompute is mandatory for it regardless, so the plan *already* mandated recompute for the non-additive metric; extending it to the cheap SUMs is free and (b) idempotent — worker re-runs, overlapping windows, crash recovery, and cross-day rollback corrections can never corrupt a total (the row is fully replaced, not delta-applied), which (c) **eliminates the same-window-vs-cross-window rollback double-count bug class** an additive "rollback-correction join" is prone to. Scope is bounded to the refresh window's affected cells (small per tick; chunked for backfill), never the whole table. The round-entity `rtp_round` table from §2 was **not built** — recompute-overwrite makes the rollup's `rounds` column itself exact-per-day, so a separate in-band PK table is unnecessary; the residual (point 5) is identical either way.

2. **Watermark assertion = `safetyMargin > 0` boot assert (NOT the plan's `margin >= statement_timeout`).** The original plan implied a boot check `safetyMargin >= statement_timeout`; that check is a **plan defect** — with the documented defaults (`DEFAULT_SAFETY_MARGIN_MS = 1000`, `statement_timeout = 5000`) it makes the shipped default config **un-bootable**. User-approved correction (R1): the cutoff formula already subtracts BOTH `statementTimeoutMs` AND `safetyMarginMs` (`cutoff = now − statement_timeout − safetyMargin`), which is what closes the uuid-PK commit-visibility skew per §1; the only boot invariant asserted is a strictly-positive margin (fail-loud in `server.ts` when the worker is enabled). The pool `statement_timeout` and the worker lag are documented as deliberately coupled.

3. **Reconciliation-caught worker bug + fix (distinct from the residual).** During D46-6 the reconciliation harness caught a real defect: a `(user,currency,day)` whose actions are ALL excluded-status (e.g. only `rejected`/`pre_rollback_pending`) produced a **phantom all-zero rollup row**, which the overlay then surfaced as a group the raw query omits (a spurious extra zero-RTP row — D44 §16 group-surface class). Fix: a `HAVING COUNT(*) FILTER (WHERE status IN ('applied','rolled_back') AND action_type IN ('bet','win')) > 0` on BOTH the user and casino recompute upserts, mirroring the raw query's row predicate exactly so the rollup never materialises a group the raw aggregate wouldn't. This is a fixed bug, NOT the documented residual.

4. **Overlay surface (`sliceRtpWindow` + `buildRtpOverlayQuery`).** The half-open `[from,to)` window tiles into: **interior** (whole UTC days fully ≤ cutoff → the `rtp_*_daily` rollup, O(days)) + **startEdge/endEdge** (≤ 2 partial UTC days → raw `actions`) + **recency** (`created_at > cutoff`, not-yet-rolled-up → raw `actions`). Edge cases handled & unit-tested: midnight-aligned bounds (interior only, no edges), start-edge-only, end-edge-only, both-edges + interior, entirely-before-cutoff (interior/edges only, no recency), entirely-in-recency (cutoff ≤ from → all raw, no rollup), spanning-cutoff, sub-day / no-whole-UTC-day (collapses to ONE startEdge), sub-second/ms bounds. **Precision note:** the API/repo bind JS `Date` (ms) so the effective window boundary is ms-precision even though PG stores `timestamptz` at µs — documented, not a bug (day-aligned recompute is unaffected). `backfilled` is a master switch: while false every read raw-falls-back (identical to pre-D46 — every existing test takes this path, suite stays green); the single awaited `onReady` boot backfill (internally chunked, `BACKFILL_CHUNK_DAYS = 7`) sets it true.

5. **Residual (irreducible, §6-defined, NOT the point-3 bug).** `rounds = COUNT(DISTINCT game_id)` is non-additive across a day/segment boundary: if the *same* `game_id` is reused on two different UTC days, Σ(per-segment `COUNT(DISTINCT)`) over interior + edges = one MORE than a single whole-window `COUNT(DISTINCT)`. Deterministic; **zero in tests / runner / all normal play** (a round's `game_id` is unique by construction); exactly the already-documented `d1_cross_round_exploit` known gap, here given a clean positive §6 definition ("a round = a distinct `(user,currency,game_id)`"). Pinned by reconciliation tests `s24`/`s24b` (asserted residual, not a failure). No scalable rollup can be bit-exact here.

6. **Re-benchmark — EXPLAIN-driven investigation, DUAL-WINDOW (2M-row dataset, dev workstation, machine-relative — spec §7).** *An earlier version of this point claimed RTP "PASS at realistic concurrency" and attributed the 100-conn miss to "benchmark self-pollution". That was wrong and is **retracted**: a clean RTP-only run with **zero** `/process` writes still misses at ≥50 conns for the worst-case window, so pollution was never the cause. The honest picture is dual-window.* `/process` **unchanged**: p99 69 / 80 ms (PRE-D46 f2: 69 / 77 ms), `non-2xx = 0` — the async single-writer worker is genuinely off the hot path (latency PASS; throughput environmental, unchanged D45 §8). **Correctness proven at 2M, not asserted:** overlay (`backfilled=true`) == raw (`backfilled=false`) byte-for-byte, casino + all 1000 users every page. EXPLAIN (ANALYZE, BUFFERS) on the live 2M data isolated the cost precisely: the rollup **interior** scan (≈31 / ≈1010 pre-aggregated rows) is **0.04–0.15 ms** (the O(days) win works); 99.7 % of any latency is the **most-recent un-settled day served raw from `actions`** (≈37 K rows, `COUNT(DISTINCT (user_id,game_id))` ≈ 38 ms) — which the overlay serves raw **by design** (a day still within the ≈6 s watermark lag, or after it, cannot be rollup-served; recency/edge overlay exists for exactly this and is reconciliation-proven exact). **Hence window choice dominates ~260×.** Clean RTP-only concurrency curve (no writes, post-ANALYZE), p99, D19 gate < 200 ms: (a) **REALISTIC window** — historical report, `to` at a past UTC midnight ≤ cutoff → pure interior: casino **6 / 12 / 17 / 24 ms**, per-user **9 / 20 / 26 / 38 ms** at 25 / 50 / 75 / 100 conns → **PASS at every concurrency incl. full 100c, ~7000 / 4000 rps**; (b) **ADVERSARIAL window** — `to` past the cutoff into "now" (what canonical `npm run benchmark` uses) → forces the one live day raw: casino **146 / 228 / 294 / 406 ms**, per-user **193 / 311 / 418 / 556 ms** → **PASS only ≤ 25c, MISS at ≥ 50c** on this box (rps flat ~350 / ~250 — single-box saturation on the inherent one-day `COUNT(DISTINCT)`, same class as `/process` throughput). **D45 §9 honest verdict:** the realistic/operative pattern **PASSES D19 at 100c with large margin** (the algorithmic 1726 ms → 0.15 ms single-query collapse is real and correct); the adversarial window-spanning-now pattern is a **documented MISS at ≥50c on dev hardware** ("document + stronger wrap-up note" band) — intrinsic & correct (bounded to one day, not the old 1.7 M-row whole-window scan), surfaced honestly, **not** bundled/excused, **not** relabelled a pass. Native monthly `actions` partitioning (§4) remains the documented production complement for the worst-case live day at billion-row scale (deliberately not in this stock-PG-compose repo).

7. **Post-investigation fix — `ANALYZE` after boot backfill (`src/server.ts`, this session).** A bulk backfill INSERT does not update planner statistics; without an `ANALYZE` the planner uses stale/empty stats on the interior scan (EXPLAIN-confirmed ~25 % worst-case penalty at 2M, and a real plan-regression risk as the rollup grows — exactly the cause D45 §9 / the plan's FAILURE-HANDLING flagged). The boot path runs `ANALYZE` on the rollup tables immediately after the awaited backfill — gated to the actual backfill, failure-safe (logged + tolerated; stale stats are degraded-but-correct, never a crash), leaving the heavily-reviewed worker transaction untouched. (Table names became `rtp_user_bucket`/`rtp_casino_bucket` in point 8's hourly refinement; the `ANALYZE` was correspondingly renamed — a stale `_daily` name there would silently no-op the fix, caught by the bug-sensitive test.) New bug-sensitive test asserts `pg_class.reltuples > 0` post-boot (verified 1720 / 721 after the hourly backfill). Full suite green (`ANALYZE` changes plans, not results — reconciliation unaffected). `actions`-table stats post-`seed:bench` are a benchmark-harness/ops concern (the bypassed wallet path means no autovacuum trigger on the bulk seed) — documented, not a worker responsibility (production `/process` writes trigger normal autovacuum).

8. **Hourly-bucket refinement (Option A — user-approved brainstorm; CLOSES the point-6 adversarial-window miss).** Point 6's adversarial miss had a single EXPLAIN-proven root cause: with a **daily** bucket the un-rollup-able mutable tail is the current *day* (≈37 K rows, `COUNT(DISTINCT)` ≈ 38 ms; at 100 conns ≈ 406 / 556 ms — MISS). A 5-round brainstorm evaluated A–H; **Option A (UTC-day → UTC-hour bucket)** was the only one that attacks the root cause (raw tail ÷24) with no new infra, no `/process` hot-path change (worker stays async/off-path), and the same reconciliation invariant (finer unit). Implemented in-place (the f3 commit is amended, not a new migration): rollup tables renamed `rtp_user_bucket`/`rtp_casino_bucket`, key `bucket timestamptz` = UTC hour-start; worker single-sources `date_trunc('hour', <ts> AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`; slice helper generalized to `RTP_BUCKET_SECONDS = 3600` (epoch-aligned `Math.floor(ms/3.6e6)*3.6e6` ≡ that SQL exactly — UTC has no DST, epoch is on an hour boundary; sub-hourly Option F is a documented fallback, never needed); overlay interior `bucket >= $start AND bucket < $end` (timestamptz, no `::date`). **Re-benchmark (clean RTP-only, post-`ANALYZE`, 2M, dual-window):** adversarial single-query 38 ms → **1.8 ms** (~21×, matching the predicted ~24× tail reduction); concurrency p99 at 25/50/75/100c — REALISTIC casino 5/11/18/22 ms, users 9/21/24/43 ms; **ADVERSARIAL casino 8/17/18/29 ms, users 16/31/61/48 ms** → **D19 PASS at every concurrency incl. full 100c, BOTH windows**, `non-2xx = 0`, adversarial rps ~5400/2900 (was ~350/250 — box no longer saturated). **Hard gate (adversarial 100c casino AND per-user p99 < 200 ms): PASS (29 / 48 ms)** — no escalation to Option F. **Correctness preserved & re-proven:** overlay == raw byte-for-byte at 2M (casino + all 976/1000 users, BOTH windows); 41-scenario reconciliation suite (was 40 — added `s22b`, an exact hour-boundary ±1 ms seam test proving the JS epoch-floor == the worker `date_trunc('hour')`); `s24`/`s24b` re-pointed cross-day → **cross-hour** `game_id`-reuse `rounds` residual — **identical residual class** (Σ-per-bucket `COUNT(DISTINCT)` non-additive across a bucket boundary), still deterministic, still **zero in tests / runner / benchmark / all normal play** (`game_id` unique per round — D6/D44 §8), §6-definable ("a round counted once per `(user,currency,bucket)` it has an applied bet in"). Trade-off recorded: boot-backfill ≈ 14 s → ≈ 173 s (≈24× more bucket groups; one-shot, awaited, read-path raw-falls-back while `backfilled=false` — bounded availability, not incorrectness); rollup row count ×~24 (still trivial — `rtp_casino_bucket` = 721 rows for 30 days; native monthly `actions` partitioning, D46 §4, remains the production complement at billion-row scale). Net: the D37/D44 §13 escalation gate is **fully closed** — RTP passes D19 at 100c for every query-window pattern, over reconciliation-proven-correct results.

**Status:** **f2 ships the benchmark + seed:bench infrastructure and records the miss honestly (does NOT implement this).** This decision is recorded now so the locked design survives the session boundary; implementation (migrations, worker, in-band `rtp_round`, read-path rewrite, reconciliation + property test gate, re-benchmark, the §6 write-up) is a **fresh session**. **Decisions touched:** [[decisions#D6]]/[[decisions#D44]] §8 (`rounds` semantics — round-entity definition, §6-documented) · [[decisions#D19]] (the RTP p99 gate this satisfies at scale) · [[decisions#D37]]/[[decisions#D44]] §13 (**escalation gate fired — this is the locked fix; closes the deferral**) · [[decisions#D8]] (idempotency replay inserts no row — worker sees nothing, no double-count) · [[decisions#D40]] (rollback/pre-rollback — refcount + status filter, exact).

## D47. Phase d 2/3 — API surface polish (pre-audit LOW 3/4/5/7 + BUG-9)

**Context.** Phase d formal pass, sub-commit 2. Five non-spec-behavioral API-surface fixes from the phase-d pre-audit + the tracked BUG-9 backlog. No spec-defined behavior changes (status codes 100/200/201/202/204/205/206 and all scenario A–J semantics are untouched); these are envelope/observability/operability polish. d1 (DB integrity + pool hardening) shipped; d3 (lifecycle + testing infra) follows.

1. **`AccountNotFoundError` (code 103) remapped HTTP 404 → 422 (pre-audit LOW 3).** 404 envelope-collided with Fastify route-miss 404s (`{code,message}` vs the old `{statusCode,error,message}`) and was semantically loose. 422 *Unprocessable Entity* is precise (the request is well-formed; the referenced account does not exist) and symmetric with 200/201/202 (all 422). The domain **code stays 103**. **Supersedes** the [[decisions#D5]] consolidated grid / [[decisions#D38]] Q7 line "103→404" (append-only history retained; this is the live mapping). Single edit in `httpStatusForCode` (ACCOUNT_NOT_FOUND joined the 422 case group; the exhaustive `never` guard still covers every ErrorCode). ~9 test assertions + 8 stale `*_404_*` test names updated to 422.

2. **BUG-9 CLOSED — uniform error envelope (tracked backlog; closes the BUG-6/BUG-7/BUG-9 class).** patterns.md "Structured-envelope discipline" had enumerated the Fastify-default-envelope surface (invalid-JSON 400, schema-validation 400, body-limit 413, route-miss 404, method 405) as deferred to "phase d, one normalization pass". This is that pass. `setErrorHandler` now normalizes **every** non-domain, non-403 error to the same `{ code, message }` shape; a new global `setNotFoundHandler` (fp-un-encapsulated, like `setErrorHandler`) does the same for route-miss/unknown-method → `{code:404,message:"Route not found"}`. **Synthetic `code` = the HTTP status** (400/404/413/500…) — explicitly **NOT a new `ErrorCode`** (the domain set stays 100/103/200/201/202/204/205/206; domain vs synthetic is disambiguated by range/context). The audit-4 M2 **5xx message scrub is preserved** (raw pg constraint/table names + post-commit "internal:" guard strings still never reach the client); only the 5xx envelope *shape* changed (`{statusCode,error,message}` → `{code:500,message:"Internal Server Error"}`). The **single** deliberate exception remains HMAC-auth failure: **HTTP 403, empty body** (spec contract, [[bugs#BUG-1]]) — MUST stay first in the handler. bugs.md BUG-9 + patterns.md updated to CLOSED.

3. **`/ready` readiness probe added; `/health` liveness-only documented (pre-audit LOW 4).** `/health` is unchanged (always `200 {status:"ok"}`, DB-independent — it is the container `HEALTHCHECK` + boot gate; a transient DB blip must not let the orchestrator kill a live process). New `src/routes/ready.route.ts` `/ready` runs `SELECT 1` → `200 {status:"ready"}` / `503 {status:"not_ready"}` (and `503` when no db is configured, e.g. `buildApp` without `db`). The probe never throws (always answers a status, never a 500). Registered after `healthRoute` in `server.ts`.

4. **HMAC_SECRET strength advisory at boot (pre-audit LOW 5).** Schema still enforces only `minLength:1` (docker-compose's zero-config `test` default must keep booting for a reviewer). `loadConfig` now `console.warn`s when `HMAC_SECRET` is `< 16` chars or a known weak/example value (`test`/`secret`/`password`/`changeme`/`change-me`). **WARN, never throw** (hard validation would break the take-home convenience). **Suppressed under `NODE_ENV=test`** so the suite output stays clean (the warn is unit-tested by forcing `NODE_ENV=production`). `console.warn` is the deliberate pre-logger exception (config loads before any Pino instance — same rationale as `db/client.ts`'s `console.error`).

5. **Cross-account `action_id` existence signal — explicitly documented accepted residual (pre-audit LOW 7; amends [[decisions#D26]]).** `action_id` is a global UUID, so `/process` can reveal whether one exists *somewhere* (never amount/account/state): cross-account rollback → 202 (canonical order = no per-sub-case oracle), `action_id` collision → 200-conflict/422, unknown-id rollback → 200 pre-rollback success (spec I/J mandate). Bounded by the single-tenant trust model (one shared HMAC secret), 122-bit UUID unguessability, and the spec-mandated I/J behavior. **No code change** — recorded in README "Limitations" #11 and a D26 amendment marker. Multi-tenant fix: scope `action_id` lookups by authenticated client.

**Quality gates:** typecheck/lint clean; `drizzle-kit generate` "no changes" (no schema this turn); full suite green (496 prior + the d2 additions). No new `ErrorCode`. No commit (user amends d1+d2).