# Code Patterns

Patterns adopted in this codebase. Follow these. Deviate only with strong reason and add the new pattern here.

---

## HMAC verification

- Lives inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`
- NEVER in `onRequest` or `preValidation` hooks
- Pure HMAC helpers in `src/lib/hmac.ts` — no Fastify import
- Thin Fastify wrapper in `src/plugins/hmac.ts`, wrapped with `fastify-plugin` so the parser + error handler apply globally
- Plugin call removes the built-in JSON parser first (`removeContentTypeParser('application/json')`) before installing its own
- Plugin takes `secret` via options (`{ secret: string }`) — server.ts passes `config.HMAC_SECRET`. Keeps the plugin pure/testable.
- `crypto.timingSafeEqual` with length pre-check (function throws on mismatch — pre-check makes it safe)
- Authorization header redacted from Pino logs
- 403 empty-body invariant: HMAC plugin throws `Error` with `statusCode: 403`; the global error handler in `src/plugins/error-handler.ts` maps any 403-status error to an empty body (see "Error handler" section below and [[bugs#BUG-1]])
- Body to `verifyHmac` is the raw `Buffer` — never `JSON.parse(body).then(stringify)`. Spec §8 example proves whitespace differences change the digest.

## Database access

- All writes inside Postgres transaction, READ COMMITTED
- `SELECT ... FOR UPDATE` on accounts(user_id, currency) row for any write touching balance
- All SQL via Drizzle (parameterized; never string-concatenated)
- Repository pattern: one file per table in `src/db/*.repository.ts`
- Services depend on repositories; never import Drizzle/pg directly
- `src/db/client.ts` exports `Db = NodePgDatabase` and `makeDb({ connectionString, max?, min? }): { db, pool }` — used by both the Fastify db plugin and standalone scripts (seed, runner, benchmark).
- `src/plugins/db.ts` is `fp`-wrapped, async; on register it (a) constructs the pool via `makeDb`, (b) issues `SELECT 1` to fail fast on bad credentials/host, (c) decorates `fastify.db` and `fastify.pool`, (d) registers an `onClose` hook that calls `pool.end()`.
- Repositories: pure functions taking `db: Db` as their first arg; return plain TS objects (never raw Drizzle row types) so service/test code never depends on Drizzle internals.

## Error handler

- One consolidated `setErrorHandler` lives in `src/plugins/error-handler.ts`, fp-wrapped; `src/server.ts` registers it AFTER plugins that throw (db, hmac) but before routes can reply to clients.
- Plugins must NEVER call `setErrorHandler` themselves. Throw plain `Error` with `statusCode` (auth: 403) or a `DomainError` subclass (business rules) and let the consolidated handler shape the response.
- Mapping rules:
  - `statusCode === 403` → empty `text/plain` body (HMAC contract)
  - `instanceof DomainError` → `{ code, message }` with HTTP status from `httpStatusForCode(code)`: 100→400, 103→404, 200/201/202→422
  - everything else → `reply.send(err)` (Fastify default 5xx/4xx envelope)
- `httpStatusForCode` lives in the same plugin and switches on the values from `models/errors.ts`'s `ErrorCode` frozen object. Use an exhaustive `switch` with a `never` guard — TypeScript will fail at compile time if a new `ErrorCode` is added without mapping, preventing silent 500s.

## BigInt reply serializer

- `src/lib/bigint-json.ts` exports `bigintReplacer` (JSON.stringify replacer) and `stringifyWithBigInt(payload)` — both throw `RangeError` if the bigint is outside `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`.
- `buildApp()` calls `app.setReplySerializer((p) => stringifyWithBigInt(p))` so any service returning `{ balance: bigint }` becomes `{ "balance": <number> }` on the wire.
- Routes do NOT declare a `response` schema for endpoints that return BigInt-bearing payloads — Fastify's `fast-json-stringify` doesn't natively understand BigInt, so the response-schema path bypasses our reply serializer. Use body schemas only.
- Acceptance test asserts the EXACT serialized string `'{"balance":74322001}'` (not `toEqual`) so we'd catch any quoting / scientific-notation regression immediately.

## Schemas (TypeBox)

- TypeBox primitives live in `src/schemas/common.ts` (`UserId`, `Currency`); per-endpoint composites live in `src/schemas/<endpoint>.ts` and re-export both the schema and the `Static<typeof X>` type alias.
- Body validation only — no `response` schemas (see "BigInt reply serializer" above).
- Ajv is configured in `buildApp()` with `removeAdditional: false, useDefaults: true, coerceTypes: false, allErrors: false`. Combined with each schema's `additionalProperties: false`, unknown fields produce a 400 at the boundary instead of being silently stripped (see [[bugs#BUG-3]] for the original Fastify default and why we override it).

## Money handling

- Postgres: BIGINT columns
- Drizzle: `bigint({ mode: 'bigint' })`
- TS: BigInt throughout services + models
- JSON response: custom serializer in `src/lib/bigint-json.ts` at the response boundary
- Aggregation: SQL `SUM(...)`, not `json_agg` + JS reduce (precision loss bug)

## Error handling

- Domain errors are typed classes with a `.code` field matching D5 in decisions.md
- `src/plugins/error-handler.ts` maps these to HTTP responses
- Transport errors (400 validation, 403 auth) handled by Fastify directly
- Domain error response: `{ code: number, message: string }`
- Auth failure response: empty body, HTTP 403

## Routes (thin)

- Validate (TypeBox schema) → call service → return
- NEVER contain SQL, business logic, or HMAC code
- One route file per endpoint: `*.route.ts`

## Services (business logic)

- No Fastify import
- Pure functions or module exports; take dependencies (db, config) via args
- Trivially unit-testable
- Orchestrate model functions + repository calls

## Models (pure)

- TypeScript types + pure functions on those types
- No imports from Fastify, db, services, routes
- Example: `canAfford(account, amount): boolean`

## Logging

- Pino structured JSON
- `redact: ['req.headers.authorization']`
- Levels: info (normal), warn (4xx client errors), error (5xx)
- No console.log anywhere — Pino only

## Server / app factory

- `src/server.ts` exports `buildApp(opts: BuildAppOptions): Promise<FastifyInstance>` — a pure factory; no `app.listen()` inside the factory itself.
- Entrypoint-gated boot lives at the bottom of `server.ts`: runs only when the file is executed directly (`realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))`).
- This pattern lets every integration test spin up an isolated app via `buildApp(...) + .inject()` — no port conflicts, no real socket.
- The wrapping try/catch at the entrypoint converts `ConfigError` → `process.stderr.write` → `process.exit(1)`. This is the ONLY place outside Pino that touches stdout/stderr — `src/config.ts` throws `ConfigError`, never `console.error`.
- ConfigError detection uses `err instanceof Error && err.name === 'ConfigError'` (not class import) because importing `config.ts` would re-trigger the validation that just threw.

## Plugins and routes — always async

- All plugins and routes use `FastifyPluginAsync` (or `FastifyPluginAsyncTypebox` when TypeBox schemas are attached).
- Never use `FastifyPluginCallback`. Never call `done()` for plugin completion.
- Rationale: most plugins will eventually need async work (db pool init, schema migration check, external secret fetch); a uniform async signature avoids style mixing and removes the silent-hang risk of forgetting `done()`.
- Async + `fp()`: `fastify-plugin` wraps async signatures unchanged — `fp(asyncFn, { name: 'x' })` works identically to the callback form.
- Parser callbacks inside `addContentTypeParser` (e.g. `parseDone`) are the parser's local API and remain callback-style — do not confuse them with the plugin's completion signal.

## Logger configuration

- Pino redact must apply to every logger instance constructed inside `buildApp()`, not just the production entrypoint.
- `buildApp()` merges `'req.headers.authorization'` into any user-supplied logger config via the `withAuthRedact` helper before instantiation. Behavior:
  - `false | undefined` → `false` (silent)
  - `true` → `{ redact: ['req.headers.authorization'] }`
  - already-constructed Pino instance (has `.child`) → returned as-is (cannot retroactively merge options)
  - options object → existing array `redact` merged with auth path; non-array `redact` (Pino's `{ paths, censor, remove }` form) is intentionally replaced — out of scope for this codebase
- Tests asserting "secret not in log output" use `buildApp({ logger: { level: 'trace', stream } })` with a captured `Writable`; the merged redact path means the assertion runs through the same redaction pipeline as production.
- Direct stdout/stderr writes are only acceptable in `src/server.ts`'s top-level catch via `process.stderr.write` — the pre-logger error surface for `ConfigError` (see [[#Server / app factory]]).

## Tests

- Vitest as runner
- fast-check for property-based tests
- Unit tests `test/unit/` mirror `src/` layout
- Integration tests `test/integration/` use Fastify `.inject()` — no real HTTP socket
- Integration tests build their own Fastify instance via `buildApp({ secret, logger })` exported from `src/server.ts`. server.ts boot logic is gated by an entrypoint check (`realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))`) so importing the module in tests does not start a listener.
- Pino output capture: pass `logger: { level: 'trace', stream }` to `buildApp` with a custom `Writable` collecting chunks. Used to assert secrets never appear in logs.
- Fixtures in `test/fixtures/` (signers, seed builders)
- File names: `<name>.spec.ts`
- describe + test titles in snake_case for grep-ability

## Naming conventions

- File suffixes: `.route.ts`, `.service.ts`, `.repository.ts`, `.spec.ts`
- DB tables: snake_case plural (`accounts`, `actions`)
- DB columns: snake_case
- TS types: PascalCase, singular (`Account`, `Action`)
- Error codes: integer constants in a frozen object