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

### BUG-2: Fastify 5 `decorateRequest('rawBody', null)` fails type-check

**What happened:** TS error: `Argument of type 'null' is not assignable to parameter of type 'GetterSetter<...>'`.

**Why:** Fastify 5 tightened the `decorateRequest` signature: for non-primitive default values (Buffer, object, array) it requires a `{ getter, setter }` pair so refs aren't shared across requests. `null` is not accepted as a sentinel for non-primitive types anymore.

**How to avoid:** Skip `decorateRequest` for properties only assigned per-request inside parsers/hooks — declare the field via module augmentation only and assign directly (`req.rawBody = body`). This is safe because each assignment creates an own-property and never shares state across requests.

**Test that would have caught it:** `npm run typecheck` (caught by the IDE diagnostic during dev).

---

## Template

### BUG-N: <short title>

**What happened:** <symptom>

**Why:** <root cause>

**How to avoid:** <prevention>

**Test that would have caught it:** <test name / approach>