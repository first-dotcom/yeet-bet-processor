# Recurring Bugs to Avoid

Subtle bugs encountered during development. Each entry: what bit us, why, how to avoid, test that catches it.

---

### BUG-1: Fastify 5 sends a default JSON 4xx body that leaks shape

**What happened:** Tests asserting `res.body === ''` for HMAC failures saw `{"statusCode":403,"error":"Forbidden","message":"Forbidden"}` instead.

**Why:** Returning `done(error)` from `addContentTypeParser` lets Fastify's default error serializer respond with its standard JSON envelope. Spec §3 requires an empty 403 body so callers can't distinguish missing-auth from bad-sig from missing-account.

**How to avoid:** Register a `fastify.setErrorHandler` (inside `src/plugins/hmac.ts`, fp-wrapped so it applies globally) that intercepts `statusCode === 403` and replies with `reply.code(403).type('text/plain').send('')`. Forward everything else to the default handler via `reply.send(err)`.

**Test that would have caught it:** `secret_not_in_error_body` and `acceptance_A__missing_authorization_returns_403` in `test/integration/auth.spec.ts` assert exact empty body.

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