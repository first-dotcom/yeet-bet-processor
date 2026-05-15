# Recurring Bugs to Avoid

Subtle bugs encountered during development. Each entry: what bit us, why, how to avoid, test that catches it.

---

### BUG-1: Fastify 5 sends a default JSON 4xx body that leaks shape

**What happened:** Tests asserting `res.body === ''` for HMAC failures saw `{"statusCode":403,"error":"Forbidden","message":"Forbidden"}` instead.

**Why:** Returning `done(error)` from `addContentTypeParser` lets Fastify's default error serializer respond with its standard JSON envelope. Spec §3 requires an empty 403 body so callers can't distinguish missing-auth from bad-sig from missing-account.

**How to avoid:** Register a single global `fastify.setErrorHandler` in `src/plugins/error-handler.ts` (fp-wrapped so it applies app-wide). The handler must:
- intercept `statusCode === 403` and reply with `reply.code(403).type('text/plain').send('')` (empty body)
- intercept `DomainError` instances and reply with `{ code, message }` at the mapped HTTP status
- delegate everything else to Fastify's default via `reply.send(err)`

HMAC plugin (`src/plugins/hmac.ts`) throws `Error` with `statusCode: 403` and never calls `setErrorHandler` itself. Setting per-plugin error handlers when global semantics are needed is dangerous — last `setErrorHandler` to register wins, which can silently break invariants. Confirm registration order in `buildApp()`: db → hmac → error-handler → routes.

**Test that would have caught it:** `secret_not_in_error_body` and `acceptance_A__missing_authorization_returns_403` in `test/integration/auth.spec.ts` assert exact empty body.

---

### BUG-2: Fastify 5 `decorateRequest('rawBody', null)` fails type-check

**What happened:** TS error: `Argument of type 'null' is not assignable to parameter of type 'GetterSetter<...>'`.

**Why:** Fastify 5 tightened the `decorateRequest` signature: for non-primitive default values (Buffer, object, array) it requires a `{ getter, setter }` pair so refs aren't shared across requests. `null` is not accepted as a sentinel for non-primitive types anymore.

**How to avoid:** Skip `decorateRequest` for properties only assigned per-request inside parsers/hooks — declare the field via module augmentation only and assign directly (`req.rawBody = body`). This is safe because each assignment creates an own-property and never shares state across requests.

**Test that would have caught it:** `npm run typecheck` (caught by the IDE diagnostic during dev).

---

### BUG-3: Fastify default Ajv `removeAdditional: 'all'` hides extra-field rejection (RESOLVED in b2.1)

**What happened:** Adding `additionalProperties: false` to the body schema and expecting an extra field to return 400 — instead got 200. A client typo (e.g. `usr_id` instead of `user_id`) would be silently stripped and the request would proceed with a partial object, eventually erroring deeper in the stack as a more confusing failure.

**Why:** Fastify 5 ships with `removeAdditional: 'all'` for backwards compatibility with loosely-typed clients. Properties NOT present in the schema are stripped BEFORE validation, so `additionalProperties: false` becomes a no-op for client-visible behavior. For a casino aggregator, silent stripping is dangerous — behavior diverges from client intent without surfacing an error.

**How avoided (resolved):** `buildApp()` in `src/server.ts` now passes `ajv: { customOptions: { removeAdditional: false, useDefaults: true, coerceTypes: false, allErrors: false } }` to the Fastify constructor. Combined with each schema's `additionalProperties: false`, unknown fields now produce a 400 validation error at the boundary.

**Test that would have caught it:** `extra_field_in_body_returns_400_validation_error` in `test/integration/balance.spec.ts`.

---

### BUG-4: Fastify error handler — `err instanceof DomainError` narrows to `never`

**What happened:** Inside `setErrorHandler((err, _req, reply) => ...)`, a clean `if (err instanceof DomainError) { reply.code(...).send({ code: err.code, message: err.message }) }` failed type-check with `Property 'code' does not exist on type 'never'`.

**Why:** Fastify types the `err` parameter as `FastifyError`, which has `code: string` (Fastify error codes like `FST_ERR_VALIDATION`). Our `DomainError` has `code: number`. The intersection `FastifyError & DomainError` reduces to `never` because the `code` field has incompatible types.

**How to avoid:** After the `instanceof DomainError` check, alias to a typed local: `const domain = err as DomainError; reply.code(httpStatusForCode(domain.code))...`. The cast is sound because `instanceof` is a runtime check; TS just can't infer through the conflicting `code` types.

**Test that would have caught it:** `npm run typecheck` (caught immediately).

---

### BUG-5: Vitest file-level parallelism races on shared Postgres rows

**What happened:** After migrating `balance.spec.ts` to use `resetDbForTest` in `beforeEach` (b3 Task 11), `npm test` failed `acceptance_C__bet_100_succeeds__balance_decreases` with `expected 74321901n to be 74322001n` — the post-bet balance was reverting to the pre-bet seed value mid-test. The same test passed in isolation (`vitest run test/integration/bet.spec.ts`).

**Why:** Vitest 2.x runs spec files in parallel workers by default. Both `balance.spec.ts` and `bet.spec.ts` use the same canonical seed account (`8|USDT|USD/USD/74322001n`) because spec scenarios B and C both name that user. While bet.spec.ts was mid-test (after `UPDATE accounts` and before its DB-state assertion), balance.spec.ts's parallel `beforeEach` fired its `resetDbForTest`, which `UPSERT`s the balance back to 74322001n — racing the assertion.

**How to avoid:** `vitest.config.ts` with `test.fileParallelism: false` serialises file execution. At our scale (5 spec files, < 3s total), the cost is negligible. Long-term alternatives if the suite grows: per-worker schema isolation, or refactor non-acceptance integration tests to use unique user_ids and only one file ever touches the canonical `8|USDT|USD` row.

**Test that would have caught it:** The full `npm test` (which we ran), specifically `acceptance_C__bet_100_succeeds__balance_decreases`. Running just `bet.spec.ts` alone hides the race.

---

### BUG-6: 415 response envelope leaks Fastify defaults — ✅ RESOLVED (b5.1, [[decisions#D35]])

**Resolution:** Closed by D35. `src/plugins/hmac.ts`'s catch-all parser now passes `new UnsupportedMediaTypeError()` (code 205) to its `done` callback; it routes through the consolidated handler → HTTP 415 `{"code":205,"message":"Unsupported Media Type"}`. Locked by `routing.spec.ts → content_type_*_code_205` exact-byte assertions; `content_type_unknown_no_hmac_bypass` retains its `not.toBe(403)` bypass-closure check.

**What happened:** The catch-all content-type parser (D24) rejects non-JSON requests with HTTP 415 and a default Fastify envelope: `{"statusCode":415,"error":"Unsupported Media Type","message":"Unsupported Media Type"}`. This differs from the project's standard error shapes — DomainErrors return `{code, message}` and 403 returns empty body — making 415 inconsistent with the rest of the API.

**Why:** `src/plugins/error-handler.ts` only has explicit branches for 403 (empty body) and DomainError (`{code, message}`). Every other error code falls through to `reply.send(err)`, which Fastify serializes with its default 4xx envelope. The 415 from the catch-all parser is one such fall-through path.

**How to avoid:** Either add a 415 branch in `setErrorHandler` that returns an empty body (matching 403) or a structured body matching the project's `{code, message}` shape; OR make the catch-all parser throw a DomainError-shaped error so it routes through the standard handler.

**Test that would have caught it:** A test asserting the EXACT bytes of the 415 response body, similar to how scenarios C and E lock the 400/code-100 body. Currently `content_type_application_xml_returns_4xx` and `content_type_missing_returns_4xx` only assert the status code, not the body shape.

---

### BUG-7: Sum-overflow guard returns Fastify default envelope — ✅ RESOLVED (b5.1, [[decisions#D34]])

**Resolution:** Closed by D34. `src/routes/process.route.ts` now `throw new AmountSumOverflowError()` (code 204 → HTTP 400) instead of the raw `Error & {statusCode}`. Locked by `win.spec.ts → batch_sum_overflows_max_safe_integer_rejected_code_204` exact bytes `{"code":204,"message":"Sum of action amounts exceeds MAX_SAFE_INTEGER"}`. (Note: `bet.spec.ts → bet_amount_exceeds_max_safe_integer_returns_400` is a different path — Ajv per-action `maximum` rejection before the route guard — and is intentionally NOT a 204 case.)

**What happened:** `src/routes/process.route.ts` rejects a batch whose `totalBet`/`totalWin` exceeds `MAX_SAFE_INTEGER` by throwing a raw `Error & { statusCode: 400 }`. The consolidated error handler has explicit branches only for 403 (empty body) and `DomainError` (`{code,message}`); everything else falls through to `reply.send(err)` → Fastify's default 4xx envelope (`{"statusCode":400,"error":"Bad Request","message":"..."}`).

**Why:** Same class as [[bugs#BUG-6]]. Introduced in b4 (pre-b5). It became *visibly* inconsistent in b5 because the new `MixedBatchTypeError` (D33, also HTTP 400) is a `DomainError` and returns the project-standard `{code:203,message}` shape — so two adjacent 400-producing guards in the same handler now emit different body schemas.

**How to avoid:** Make the sum-overflow guard throw a `DomainError` subclass with a reserved code (candidate: a future D-n decision adding e.g. code 204 `AMOUNT_SUM_OVERFLOW` mapped to 400 in `httpStatusForCode`'s exhaustive switch), so it routes through the standard `{code,message}` path. Deliberately deferred: it predates b5, is out of b5 scope, and adding an error code requires its own decision entry. Tracked here as a known gap (not reopened during b5 to keep the change surface scoped — flagged in the Task 6 code-quality review).

**Test that would have caught it:** A test asserting the EXACT bytes of the sum-overflow 400 body (currently `bet.spec.ts → bet_amount_exceeds_max_safe_integer_returns_400` and `win.spec.ts → batch_sum_overflows_max_safe_integer_rejected` assert only the status code, not the body shape — same blind spot as BUG-6).

---

### BUG-8: Repo helper's empty-array early-return is invisible to vi.fn() mocks

**What happened:** `markRolledBack(tx, actionIds)` early-returns when `actionIds.length === 0` (so it issues no SQL and is a true no-op). The b5 wallet.service unit tests assert `expect(mockMarkRolledBack).not.toHaveBeenCalled()` for the 201/202 reject paths. With a bare `vi.fn()` mock, calling `markRolledBack(tx, [])` from the service would still register a spy call and fail that assertion — the mock does not replicate the real function's early-return.

**Why:** `vi.mock(... actions.repository ...)` replaces the module with bare spies; the real empty-guard lives in the replaced implementation, so the mock cannot "no-op" the way production does. The service must therefore make the no-call observable at its own layer.

**How to avoid:** The service guards the call: `if (applies.length > 0) markRolledBack(tx, applies.map(...))`. This is **redundant in production** (the repo already early-returns on `[]`) but makes "no rollback transition happened" assertable in unit tests, and skips a needless awaited round-trip. The guard is commented as intentional in `wallet.service.ts`. General rule: when a unit test asserts a boundary fn was NOT called, the service must make that observable itself — don't rely on the real fn's internal short-circuit, which the mock doesn't have.

**Test that would have caught it:** `wallet.service.spec.ts → rollback_of_rollback_target_returns_rollback_rejected_201` (and the other reject-path tests) — they assert `mockMarkRolledBack` / `mockUpdateBalance` were not called.

---

### BUG-9: "Invalid JSON" path still leaks the Fastify default envelope — KNOWN GAP, deferred ([[decisions#D36]])

**What happened:** `src/plugins/hmac.ts`'s `application/json` content-type parser, on a request with a VALID HMAC signature but a malformed JSON body, fails with a raw `Error & { statusCode: 400 }` → Fastify default envelope (`{"statusCode":400,"error":"Bad Request","message":...}`). Same class as the now-closed BUG-6/BUG-7: every other domain error is `{code,message}` but this one is the Fastify default.

**Why:** Surfaced during the b5.1-1 code review once 204/205 made structured envelopes the norm — the invalid-JSON path is the last raw-`Error` exit besides the deliberate 403 empty-body. It is NOT introduced by b5/b5.1; it pre-dates them.

**How to avoid:** Convert it to a `DomainError` subclass with a reserved code (a future decision, e.g. `INVALID_JSON` mapped to 400). Deliberately deferred: b5.1's scope locked the new codes to 204/205 ([[decisions#D34]]/[[decisions#D35]]); this path is asserted by an HMAC-contract test (`auth.spec.ts → sig_check_runs_before_json_parse__good_sig_with_malformed_json_returns_400`) and changing its body shape needs its own decision + test update. Tracked in [[decisions#D36]]; NOT bundled into the b5 commit. The 403 HMAC-failure empty-body path is a separate, deliberate spec exception (must NOT become `{code,message}`).

**Test that would have caught it:** An exact-bytes assertion on the good-sig + malformed-JSON response body (current test asserts only `statusCode === 400`).

---

### Audit note (b5.1): intentionally-retained unreferenced exports

The b5.1 dead-export audit found, besides the deleted `BalanceLookupRequest` (a genuinely obsolete b2 request schema, removed): `ActionInput`/`BetActionInput`/`WinActionInput`/`RollbackActionInput` (the `Static<typeof …Schema>` aliases) and `models/account.ts → canAfford` have zero cross-file references. These are **kept on purpose, not dead code**: the `*Input` aliases are the documented schemas convention (patterns.md "Schemas (TypeBox)": re-export both the schema and its `Static` alias); `canAfford` is the canonical pure-model example in patterns.md ("Models (pure)"), predates b5, and removing it would ripple into the pattern doc and b1/b2 surface — out of b5.1 scope. Recorded here so a future audit doesn't re-flag them as accidental.

---

## Template

### BUG-N: <short title>

**What happened:** <symptom>

**Why:** <root cause>

**How to avoid:** <prevention>

**Test that would have caught it:** <test name / approach>
