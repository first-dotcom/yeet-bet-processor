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
- 403 empty-body invariant enforced via `fastify.setErrorHandler` inside the plugin (see [[bugs#BUG-1]])
- Body to `verifyHmac` is the raw `Buffer` — never `JSON.parse(body).then(stringify)`. Spec §8 example proves whitespace differences change the digest.

## Database access

- All writes inside Postgres transaction, READ COMMITTED
- `SELECT ... FOR UPDATE` on accounts(user_id, currency) row for any write touching balance
- All SQL via Drizzle (parameterized; never string-concatenated)
- Repository pattern: one file per table in `src/db/*.repository.ts`
- Services depend on repositories; never import Drizzle/pg directly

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