# Recurring Bugs to Avoid

Subtle bugs hit during development. Each entry: symptom, root cause, prevention, the test that catches it, status.

---

### BUG-1: Fastify 5 sends a default JSON 4xx body that leaks shape

**Symptom:** Tests asserting `res.body === ''` for HMAC failures saw `{"statusCode":403,"error":"Forbidden","message":"Forbidden"}`.

**Root cause:** `done(error)` from `addContentTypeParser` lets Fastify's default serializer respond with its JSON envelope. Spec §3 requires an empty 403 body so callers can't distinguish missing-auth from bad-sig from missing-account.

**Prevention:** One global `fastify.setErrorHandler` in `src/plugins/error-handler.ts` (fp-wrapped). It intercepts `statusCode === 403` → `reply.code(403).type('text/plain').send('')`. The HMAC plugin throws `Error` with `statusCode: 403` and never calls `setErrorHandler` itself (last registration wins — silent invariant breakage). Registration order in `buildApp()`: db → hmac → error-handler → routes. (The original "delegate everything else via `reply.send(err)`" rule was **superseded** by [[bugs#BUG-9]]/[[decisions#D47]] §2 — all non-domain errors now normalize to `{code,message}`; the 403 empty-body branch is unchanged and stays first.)

**Test:** `auth.spec.ts → secret_not_in_error_body`, `acceptance_A__missing_authorization_returns_403` (exact empty body).

---

### BUG-2: Fastify 5 `decorateRequest('rawBody', null)` fails type-check

**Symptom:** TS: `Argument of type 'null' is not assignable to parameter of type 'GetterSetter<...>'`.

**Root cause:** Fastify 5 requires a `{ getter, setter }` pair for non-primitive `decorateRequest` defaults; `null` is no longer accepted as a sentinel.

**Prevention:** Skip `decorateRequest` for per-request-only fields — declare via module augmentation and assign directly (`req.rawBody = body`). Each assignment is an own-property; no cross-request state.

**Test:** `npm run typecheck`.

---

### BUG-3: Fastify default Ajv `removeAdditional: 'all'` hides extra-field rejection — RESOLVED (b2.1)

**Symptom:** `additionalProperties: false` + an extra field returned 200, not 400. A client typo (`usr_id`) was silently stripped and processed as a partial object.

**Root cause:** Fastify 5 ships `removeAdditional: 'all'` — unknown properties stripped before validation, making `additionalProperties: false` a no-op.

**Prevention (resolved):** `buildApp()` passes `ajv: { customOptions: { removeAdditional: false, useDefaults: true, coerceTypes: false, allErrors: false } }`. Unknown fields now 400 at the boundary. (`useDefaults` later flipped to `false` — [[decisions#D43]] sub-decision 11.)

**Test:** `balance.spec.ts → extra_field_in_body_returns_400_validation_error`.

---

### BUG-4: `err instanceof DomainError` narrows to `never` in `setErrorHandler`

**Symptom:** `Property 'code' does not exist on type 'never'` after a clean `instanceof DomainError` check.

**Root cause:** Fastify types `err` as `FastifyError` (`code: string`); `DomainError` has `code: number`. The intersection reduces `code` to `never`.

**Prevention:** After the `instanceof` check, alias to a typed local: `const domain = err as DomainError`. Sound — `instanceof` is a runtime check.

**Test:** `npm run typecheck`.

---

### BUG-5: Vitest file-level parallelism races on shared Postgres rows

**Symptom:** `acceptance_C__bet_100_succeeds__balance_decreases` failed `expected 74321901n to be 74322001n` under full `npm test`; passed in isolation.

**Root cause:** Vitest runs spec files in parallel workers. `balance.spec.ts` and `bet.spec.ts` both use the canonical seed account; one file's `resetDbForTest` in `beforeEach` upserted the balance back mid-assertion of the other.

**Prevention:** `vitest.config.ts` `test.fileParallelism: false`. Cost negligible at this scale. Long-term: per-worker schema isolation or unique user_ids per file (see patterns.md "Test user isolation").

**Test:** Full `npm test` (the race only appears cross-file).

---

### BUG-6: 415 response envelope leaked Fastify defaults — RESOLVED (b5.1, [[decisions#D35]])

**Symptom:** The catch-all content-type parser ([[decisions#D24]]) rejected non-JSON with the Fastify-default 415 envelope `{"statusCode":415,...}` — inconsistent with the project's `{code,message}`.

**Root cause:** `error-handler.ts` only branched on 403 and `DomainError`; everything else fell through to `reply.send(err)`.

**Resolution:** Closed by [[decisions#D35]]. The catch-all parser passes `new UnsupportedMediaTypeError()` (code 205) to `done` → HTTP 415 `{"code":205,"message":"Unsupported Media Type"}`. Locked by `routing.spec.ts → content_type_*_code_205` (exact bytes) + `content_type_unknown_no_hmac_bypass` (`not.toBe(403)`).

---

### BUG-7: Sum-overflow guard returned Fastify default envelope — RESOLVED (b5.1, [[decisions#D34]])

**Symptom:** `process.route.ts` rejected an over-`MAX_SAFE_INTEGER` batch with a raw `Error & { statusCode: 400 }` → Fastify-default envelope. Same class as [[bugs#BUG-6]]; visible once `DomainError`-shaped 400s landed beside it.

**Resolution:** Closed by [[decisions#D34]]. Now `throw new AmountSumOverflowError()` (code 204 → 400). Locked by `win.spec.ts → batch_sum_overflows_max_safe_integer_rejected_code_204` (exact bytes). Note: `bet.spec.ts → bet_amount_exceeds_max_safe_integer_returns_400` is a different path (Ajv per-action `maximum`) and is intentionally not a 204 case.

---

### BUG-8: Repo helper's empty-array early-return is invisible to `vi.fn()` mocks

**Symptom:** `wallet.service.spec.ts` 201/202 reject-path tests assert `expect(mockMarkRolledBack).not.toHaveBeenCalled()`. Calling `markRolledBack(tx, [])` from the service still registers a spy call — the bare mock doesn't replicate the real fn's `actionIds.length === 0` early-return.

**Root cause:** `vi.mock` replaces the module with bare spies; the real empty-guard lives in the replaced implementation.

**Prevention:** The service owns the guard: `if (applies.length > 0) markRolledBack(tx, …)`. Redundant in production, but makes "no rollback transition happened" assertable, and skips a needless round-trip. General rule: when a unit test asserts a boundary fn was NOT called, the service makes that observable itself — never rely on the real fn's internal short-circuit.

**Test:** `wallet.service.spec.ts → rollback_of_rollback_target_returns_rollback_rejected_201` (+ other reject-path tests).

---

### BUG-9: "Invalid JSON" path leaked the Fastify default envelope — CLOSED (phase d 2/3, [[decisions#D47]])

**Symptom:** A valid HMAC + malformed JSON body failed with a raw `Error & { statusCode: 400 }` → Fastify-default envelope. Last raw-`Error` exit besides the deliberate 403. Same class as the closed [[bugs#BUG-6]]/[[bugs#BUG-7]]; pre-dates b5.

**Root cause:** `error-handler.ts` branched only on 403 and `DomainError`; the JSON-parse path fell through.

**Resolution (phase d 2/3, [[decisions#D47]] §2):** the deferred one-pass normalization shipped. `setErrorHandler` normalizes EVERY non-domain, non-403 error to `{ code, message }` (synthetic `code` = HTTP status, NOT a new `ErrorCode`); a global `setNotFoundHandler` does the same for route-miss/unknown-method. Invalid-JSON 400 is now `{code:400,message:"Invalid JSON"}`. The 5xx message scrub (audit-4 M2) is preserved; the 403 empty-body path stays the single deliberate exception. Closes the BUG-6/7/9 envelope-inconsistency class. **Status: CLOSED.**

---

### Audit note (b5.1): intentionally-retained unreferenced exports

The b5.1 dead-export audit kept (not dead code): `ActionInput`/`BetActionInput`/`WinActionInput`/`RollbackActionInput` (the documented `Static<typeof …Schema>` aliases — patterns.md "Schemas") and `models/account.ts → canAfford` (the canonical pure-model example in patterns.md "Models", predates b5). Only the genuinely obsolete `BalanceLookupRequest` was removed. Recorded so a future audit doesn't re-flag these as accidental.

---

### BUG-10: Uppercase-hex UUID `action_id` → HTTP 500 — CLOSED (audit-1, [[decisions#D43]])

**Symptom:** A spec-valid uppercase-hex UUID (RFC 4122 §3 permits it on receipt) caused an uncaught 500. Silent face: a mixed-case `original_action_id` misclassified its rollback target as `pre_rollback_pending` instead of reversing it — wrong balance, no error.

**Root cause:** Postgres canonicalizes the `uuid` column to lowercase; the service keyed its in-memory maps by the raw client string, so an uppercase id never matched the stored row.

**Prevention:** `.toLowerCase()` `action_id`/`original_action_id` at the single route-ingest chokepoint (`process.route.ts`). Do NOT tighten the `Uuid` regex to lowercase-only — RFC 4122 §3 forbids rejecting uppercase ([[decisions#D43]] sub-decision 1).

**Test:** `test/integration/uuid-normalization.spec.ts`. **Status: CLOSED.**

---

### BUG-11: Defensive throws inside the tx callback would silently abort the tx — CLOSED (audit-2, [[decisions#D43]])

**Symptom:** Two defensive assertions lived inside `db.transaction`. Unreachable today, but a future refactor making either reachable would silently roll back the whole callback — wiping audit/rejection rows and breaking [[decisions#D8]] replay history.

**Root cause:** Drizzle rolls the whole callback back on any throw; an assertion after `insertActions` destroys those INSERTs.

**Prevention:** The tx returns a `TxCommitted` intermediate; the transactions-array builder and its invariant assertions run post-commit. A post-commit throw aborts the request (→ 500) without un-committing rows. Only the cross-account `23505/actions_pkey` race may throw in-tx (pg auto-aborts → re-thrown `IdempotencyConflictError`).

**Test:** Structural relocation; covered by the full idempotency-replay suite. **Status: CLOSED** ([[decisions#D43]] sub-decision 5).

---

### BUG-12: In-batch rollback-of-sibling-rollback misclassified as pre-rollback — CLOSED (audit-3, [[decisions#D43]])

**Symptom:** Batch `[rollback r1→b1(applied), rollback r2→r1]` resolved `r2` as `pre_rollback_pending` instead of **201**. Cross-request the same shape was correct — only the same-batch case was wrong. The only real service-code defect of the audit cycle.

**Root cause:** The in-order walk overlaid the rollback's *target* as `rolled_back` but never registered `r1`'s own `action_id` as an in-batch target, so `r2`'s classifier missed the same-batch `r1`.

**Prevention:** On the applied-rollback branch, also `inBatchTargets.set(a.action_id, {actionType:'rollback', amount:targetAmount, …, status:'applied'})` (~13 lines). `classifyRollback` then hits `target.actionType==='rollback'` → **201** at any chain depth, matching cross-request behavior.

**Test:** `process.spec.ts → in_batch_rollback_of_sibling_rollback_returns_201` + the chain-depth-3 cross-request test. **Status: CLOSED** ([[decisions#D43]] sub-decision 6).

---

### BUG-13: Unexpected 5xx echoed `err.message` to the client — CLOSED (audit-4, [[decisions#D43]])

**Symptom:** The catch-all `reply.send(err)` serialized `err.message` for any non-`DomainError`, non-403 error — raw Postgres constraint/table names and post-commit `internal:` assertion strings reached clients.

**Root cause:** Only 403 and `DomainError` had explicit branches; everything else fell through to Fastify's default serializer (message not hidden).

**Prevention:** Any non-`DomainError`/non-403 error resolving to `≥500` replies with a generic constant message (Fastify-default *shape* at the time; later normalized to `{code:500,…}` by [[decisions#D47]] §2). Real error still logged at `error` level. Only the *leak* was urgent; the envelope-shape normalization was the separately-tracked [[bugs#BUG-9]] class.

**Test:** `error-handler.spec.ts → unexpected_5xx_does_not_leak_error_message`, `domain_error_branch_still_precedes_the_5xx_scrub`. **Status: CLOSED** ([[decisions#D43]] sub-decision 10).

---

## Template

### BUG-N: <short title>

**Symptom:** <what bit us>

**Root cause:** <why>

**Prevention:** <how to avoid>

**Test:** <test name / approach>
