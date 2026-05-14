# Code Patterns

Patterns adopted in this codebase. Follow these. Deviate only with strong reason and add the new pattern here.

---

## HMAC verification

- Lives inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`
- NEVER in `onRequest` or `preValidation` hooks
- Pure HMAC helpers in `src/lib/hmac.ts` — no Fastify import
- Thin Fastify wrapper in `src/plugins/hmac.ts`
- `crypto.timingSafeEqual` with length pre-check (function throws on mismatch — pre-check makes it safe)
- Authorization header redacted from Pino logs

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

## Tests

- Vitest as runner
- fast-check for property-based tests
- Unit tests `test/unit/` mirror `src/` layout
- Integration tests `test/integration/` use Fastify `.inject()` — no real HTTP socket
- Fixtures in `test/fixtures/` (signers, seed builders)
- File names: `<name>.spec.ts`
- describe titles in snake_case for grep-ability

## Naming conventions

- File suffixes: `.route.ts`, `.service.ts`, `.repository.ts`, `.spec.ts`
- DB tables: snake_case plural (`accounts`, `actions`)
- DB columns: snake_case
- TS types: PascalCase, singular (`Account`, `Action`)
- Error codes: integer constants in a frozen object