# Code Patterns

Patterns adopted in this codebase. Follow these. Deviate only with strong reason and add the new pattern here.

---

## Canonical walk (wire-shape-correct — authoritative; see [[decisions#D38]], [[decisions#D39]])

bet+win are authoritatively covered here (b4-redux). Rollback was re-derived and shipped in b5-redux — the now-active "Rollback handling", "Pre-rollback handling", and "Three-way action union" sections below ([[decisions#D40]]) replace the pre-reset REFERENCE-ONLY versions. The old "Mixed-type batches (bet + win)" section was deleted as contradictory noise. Follow this:

**Wire shape.** Request envelope: `{ user_id, currency, game?, game_id?, finished?, actions? }`. `game`/`game_id` are envelope-level and REQUIRED when `actions` present; `finished` is envelope-level and OPTIONAL (D39 — spec scenarios D/F/G/H omit it; absent ⇒ persisted `null`; audit metadata only, no gating — "a HINT, not a STATE"). bet/win action = `{ action:'bet'|'win', action_id, amount }` (NO per-action game_id/finished). No `actions` (or empty) ⇒ balance lookup → `{ balance }`. Success-with-actions response (exact field order): `{ game_id, transactions:[{action_id, tx_id}], balance }` — NO `status` on the wire. `game_id` is opaque **text**, not a UUID.

**Service (one `db.transaction`):** `findForUpdate` (→ `account_not_found`); `preBatchBalance = balance`. **Classifier:** one `findActionsByIds` (`inArray`) SELECT; per action → `NEW` | `REPLAY(storedRow)` (payload-identity match on `(userId,currency,actionType,amount,originalActionId)` — cross-type same-`action_id` → mismatch) | `PAYLOAD_MISMATCH`. Any mismatch → return `{kind:'idempotency_conflict'}` (route throws OUTSIDE tx → 422/code 200). **Pass 1** (funding gate): `Σ amount` over `NEW ∧ action==='bet'` only — the reduce discriminates by `action.action` (bet → contribute, win → 0). Wins never raise the gate (D21 amended). Replays contribute 0. `> preBatchBalance` → all NEW rows `rejected`/100 (replays untouched) → `insufficient_funds`. **Pass 2** (in request order, atomic): running from `preBatchBalance`, NEW bet `−amount`, NEW win `+amount`, REPLAY 0; explicit per-type branch (no bare `else` — b5-redux rollback must not fall into the win path); floor `<0` ⇒ same as Pass 1 fail (only a bet can trip it). **Then the D39 balance-range guard, BEFORE any write:** `running > MAX_SAFE` → return `{kind:'balance_overflow'}` (nothing persisted — a post-write/route-post-success check would poison the account with an unrenderable balance). Else persist NEW rows only (`applyTx:true` → fresh tx_id); echo REPLAY rows verbatim; `updateBalance` iff running changed. Return `success` with transactions in request order. The ONLY in-tx throw is the cross-account `23505`/`actions_pkey` race (pg auto-aborts) → re-throw `IdempotencyConflictError`. Return-result-object pattern everywhere else (never throw inside the tx — audit/rejected rows must commit).

**Sum-overflow (route, pre-service):** per-type — `totalBet`/`totalWin` summed separately, either `> MAX_SAFE` → `AmountSumOverflowError` (400/code 204, broadened message "Sum or resulting balance exceeds MAX_SAFE_INTEGER", D39).

**Envelope (C4):** PAYLOAD_MISMATCH/23505 → 422 `{code:200,message}`; Pass1/Pass2 fail → 4xx `{code:100,message}` (no transactions); `balance_overflow` (service) or per-type sum overflow (route) → 400 `{code:204,message}` (no transactions, nothing persisted); pass + ≥1 NEW applied or ≥1 REPLAY non-rejected → 200 `{game_id,transactions,balance}`; all-REPLAY all-`rejected` → cached rejection `{code,message}` (no transactions).

---

## HMAC verification

- Lives inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`
- NEVER in `onRequest` or `preValidation` hooks
- Pure HMAC helpers in `src/lib/hmac.ts` — no Fastify import
- Thin Fastify wrapper in `src/plugins/hmac.ts`, wrapped with `fastify-plugin` so the parser + error handler apply globally
- Plugin call removes ALL built-in parsers first (`removeAllContentTypeParsers()`) before installing its own. This kills Fastify's default text/plain parser too — without this, the HMAC layer is bypassable by a text/plain body (see [[decisions#D24]])
- After installing the application/json HMAC parser, a catch-all `addContentTypeParser('*')` rejects every other content-type with HTTP 415 (→ `{code:205,message}` — `UnsupportedMediaTypeError`, [[decisions#D35]]). Closes the defense-in-depth gap where non-JSON requests would otherwise reach the route handler without HMAC enforcement
- Plugin takes `secret` via options (`{ secret: string }`) — server.ts passes `config.HMAC_SECRET`. Keeps the plugin pure/testable.
- `crypto.timingSafeEqual` with length pre-check (function throws on mismatch — pre-check makes it safe)
- Authorization header redacted from Pino logs
- 403 empty-body invariant: HMAC plugin throws `Error` with `statusCode: 403`; the global error handler in `src/plugins/error-handler.ts` maps any 403-status error to an empty body (see "Error handler" section below and [[bugs#BUG-1]])
- Body to `verifyHmac` is the raw `Buffer` — never `JSON.parse(body).then(stringify)`. Spec §8 example proves whitespace differences change the digest.

## Transactional batch processing

For any request that mutates state across multiple rows (today: `processActions`; tomorrow: rollback fan-out, RTP snapshot writes), use the **return-result-object** pattern, NOT throw-inside-tx:

```ts
type TxResult =
  | { kind: 'success'; balance: bigint; transactions: ActionResult[] }
  | { kind: 'insufficient_funds'; rejectedActions: ActionResult[] }
  | { kind: 'account_not_found' }

const result = await db.transaction(async (tx) => {
  const account = await findForUpdate(tx, userId, currency) // .for('update') row lock
  if (!account) return { kind: 'account_not_found' as const }
  if (insufficient) {
    await insertActions(tx, [/* status:'rejected', errorCode:100, applyTx:false */])
    return { kind: 'insufficient_funds' as const, rejectedActions: ... }
  }
  await insertActions(tx, [/* status:'applied', applyTx:true */])
  await updateBalance(tx, userId, currency, balanceAfter)
  return { kind: 'success' as const, balance: balanceAfter, transactions: ... }
})

// Throws happen OUTSIDE the tx so the rejected/audit rows commit:
if (result.kind === 'account_not_found') throw new AccountNotFoundError()
if (result.kind === 'insufficient_funds') throw new InsufficientFundsError(result.rejectedActions)
return { balance: result.balance, transactions: result.transactions }
```

Why:
- Drizzle's `db.transaction(async (tx) => …)` rolls the ENTIRE callback back if you throw inside. Throwing on a rejected-action would also wipe its audit INSERT, breaking [[decisions#D8]] (idempotency replay needs the rejected row).
- Discriminated `TxResult` keeps the service pure (returns data); the route translates to HTTP. Type-safe at the boundary.
- The `kind: '…' as const` annotations are needed for TS to narrow the union correctly across branches.

**Post-commit assertions outside the tx (audit-2, [[bugs#BUG-11]] / [[decisions#D43]] sub-decision 5).** Defensive invariant checks must NOT live inside the tx callback — a throw there rolls back the *whole* callback, wiping the audit/rejection INSERTs and breaking [[decisions#D8]] replay history. The tx returns a `TxCommitted` intermediate (`{kind:'committed', balance, verdicts, insertedRows}`); the response-`transactions` builder and its `internal:` invariant assertions run *post-commit*, so a defensive throw aborts the request (→ 500, message-scrubbed per [[bugs#BUG-13]]) without un-committing already-persisted rows. The ONLY in-tx throw is the cross-account `23505/actions_pkey` race (pg has already auto-aborted) → re-thrown `IdempotencyConflictError`.

Lock acquisition: `tx.select().from(accounts).where(...).for('update').limit(1)` — pessimistic row lock that serialises concurrent writers per account row. Confirmed sufficient for the b3 concurrency probe (`applied=5, rejected=5, balance=0n` from 10 parallel POSTs against balance=500) AND the b4 mixed-batch probe (10 parallel POSTs each `[bet 50, win 50]` against balance=500 — all 20 actions applied, balance stays 500n, no double-counting).

`finished: boolean | null` (nullable bool) — preferred over text-encoded `'true' | 'false' | null`; spec §2.1 doesn't pin persistence semantics, so we use the natural type.

### Rollback handling (b5-redux — active; [[decisions#D40]])

Rollback classification is FUSED into the in-request-order resolution walk (Q4 OPEN-2) — it is NOT a pre-pass (in-batch sibling resolution is order-dependent). bet/win classification stays the pre-pass (NEW/REPLAY/MISMATCH by action_id; Q10 identity tuple — rollback identity = `original_action_id`, amount excluded as server-derived). The walk maintains `inBatchTargets` (action_id → effective `{actionType,amount,scope,status}`; a NEW bet/win registers as `applied`; an applied rollback overlays its **target** as `rolled_back` **and** registers its **own** `action_id` as `{actionType:'rollback',status:'applied'}` so a same-batch rollback-of-that-rollback classifies as **201**, matching cross-request behavior at any chain depth — [[bugs#BUG-12]] / [[decisions#D43]] sub-decision 6; omitting the self-registration was the one real service defect of the audit cycle) and `inBatchPendingClaims` (set of `original_action_id`s a same-batch pre-rollback has claimed).

State machine canonical order, per NEW rollback (`classifyRollback`): target not found → (`hasPendingClaim` [committed ∪ in-batch] ? reject **202** [D30 item 3] : `pre_pending`) → scope mismatch reject **202** [D26] → `target.actionType==='rollback'` reject **201** → `target.status≠'applied'` reject **202** → applied: delta = `+target.amount` (bet) | `−target.amount` (win), queue target for `markRolledBack`. The order prevents a cross-account state-enumeration oracle. The state machine runs ONLY for NEW verdicts — a replayed rollback is echoed by the classifier and never re-evaluated against its (now-`rolled_back`) target.

All rollback rows persist a fresh `tx_id` (Q1) EXCEPT 201/202 `rejected` rows (`tx_id` null, [[decisions#D8]]). Applied rollback persists the **TARGET's** amount; pre_pending/rejected persist amount NULL; `original_action_id` is set on every rollback row (CHECK `chk_rollback_has_original_action_id`).

Pass 1 = Σ over NEW **applied bets** only (Q5b — rollback credits/debits and matched-noop bets NEVER raise the funding gate; the load-bearing anti-abuse line extending [[decisions#D21]]-amended). Pass 2 walks per-action deltas in request order; a rollback-of-win debit can trip the non-negative floor, a credit cannot. Persist order: insert NEW rows → `markRolledBack(targetIds)` (so a same-batch sibling target exists as `applied` before the `WHERE status='applied'` transition) → `updateBalance`. The service guards `if (targetIds.length>0) markRolledBack(...)` ([[bugs#BUG-8]] unit-observability). Envelope kinds: `rollback_rejected` (C4 row 4b/4c → route throws 201/202 → 422); `partial_success` ≡ `success` on the wire (200). Return-result-object pattern preserved (no throw inside the tx — audit rows must commit).

## Pre-rollback handling (b5-redux — active; [[decisions#D40]])

The bet/win noop check runs BEFORE Pass 1 (so a matched-noop is excluded from `totalBet`). Match sources: (a) committed `pre_rollback_pending` rows whose `originalActionId == bet/win.action_id`, **scope-matched** to `(userId,currency)` via `findPendingPreRollbacksForActionIds` (Q3 OPEN-1 — a stray pre-rollback in another account does NOT suppress this bet); (b) an in-batch pending claim from an earlier rollback in the SAME batch (`inBatchPendingClaims`). A match → status `noop_matched_pre_rollback`, real amount, `originalActionId` NULL, fresh `tx_id` (Q1), delta 0; the pending row stays `pre_rollback_pending` forever ([[decisions#D9]]). The `FOR UPDATE` lock + in-tx ordering closes the bet-applies-then-rollback-sees-applied race (`H3_parallel_rollback_and_bet_same_action_id_one_wins` asserts the two deterministic outcomes: `rolled_back` or `noop_matched_pre_rollback`).

**D30.5:** matched-noop is a non-event — it persists as `noop_matched_pre_rollback` even when a sibling fails Pass 1/Pass 2 (`rejectAllNew` flattens every other NEW row to `rejected`/100 but NOT the noop rows — a non-event cannot be rejected for insufficient funds). The ONLY exception is `balance_overflow` (204), a pre-write guard that persists **nothing** (parity with the b4-redux E4 test; D30.5 is scoped to funding/floor code 100, not overflow).

One widened `findActionsByIds` SELECT (incoming ids ∪ rollback original ids) serves both the classifier and rollback target resolution; one batched `findPendingPreRollbacksForActionIds` serves both the bet/win noop check and the rollback D30-item-3 check. +1 SELECT vs b4-redux, batched (not N+1).

## Three-way action union (b5-redux — active; [[decisions#D40]])

`ActionSchema = Type.Union([BetActionSchema, WinActionSchema, RollbackActionSchema])`. TypeBox `Type.Union` → JSON-Schema `anyOf`; the three branches are disjoint by the `action` literal and each is `additionalProperties:false`. Under the project's Ajv config (`removeAdditional:false, coerceTypes:false, allErrors:false`) a valid action matches exactly one branch; any unknown field/type/foreign-key fails all three → **HTTP 400**. No Ajv `discriminator`/`oneOf` needed (the proven 2-way mechanism extends unchanged). Rollback wire shape = 3 fields ONLY (`action, action_id, original_action_id`) — no amount/game_id/finished ([[decisions#D31]]). Internal `Action` widened to `BetAction | WinAction | RollbackAction`; the route maps the validated wire shape via a 3-way ternary.

## Wire-input normalization (route boundary — audit-1, [[bugs#BUG-10]] / [[decisions#D43]] sub-decision 1)

- `action_id` and `original_action_id` are `.toLowerCase()`-normalized at the **single route-ingest chokepoint** (`src/routes/process.route.ts`), as the validated wire shape is mapped to the internal `Action[]`. Every downstream lookup (classifier maps, `inBatchTargets`, pending claims), comparison, and stored row then uses one canonical lowercase form.
- Rationale: RFC 4122 §3 mandates receivers accept any hex case; Postgres canonicalizes the `uuid` column to lowercase. Without ingest normalization an uppercase incoming id never matches the stored lowercase row → HTTP 500 (lookup miss) or — for rollback — *silent* mis-resolution (target recorded `pre_rollback_pending` instead of reversed).
- Do **NOT** push this into the schema by tightening the `Uuid` regex to lowercase-only — RFC 4122 forbids rejecting uppercase on receipt. The regex stays case-insensitive (`[0-9a-fA-F]`); normalization is a route-layer transform, not a validation rule.
- Asymmetry (deliberate): the **HMAC digest** is lowercase-only and rejected if uppercase ([[decisions#D43]] sub-decision 12) — `crypto…digest('hex')` has one canonical form and no standard mandates case-insensitive receipt, unlike RFC 4122 for UUIDs. Documented in `lib/hmac.ts`.
- General rule: normalize externally-supplied identifiers once, at the boundary, before they reach any map key or DB predicate — never normalize ad hoc downstream.

## Database access

- All writes inside Postgres transaction, READ COMMITTED
- `SELECT ... FOR UPDATE` on accounts(user_id, currency) row for any write touching balance
- All SQL via Drizzle (parameterized; never string-concatenated)
- Repository pattern: one file per table in `src/db/*.repository.ts`
- Services depend on repositories; never import Drizzle/pg directly
- `src/db/client.ts` exports `Db = NodePgDatabase` and `makeDb({ connectionString, max?, min? }): { db, pool }` — used by both the Fastify db plugin and standalone scripts (seed, runner, benchmark).
- `src/plugins/db.ts` is `fp`-wrapped, async; on register it (a) constructs the pool via `makeDb`, (b) issues `SELECT 1` to fail fast on bad credentials/host, (c) decorates `fastify.db` and `fastify.pool`, (d) registers an `onClose` hook that calls `pool.end()`.
- Repositories: pure functions taking `db: Db` as their first arg; return plain TS objects (never raw Drizzle row types) so service/test code never depends on Drizzle internals.
- Schema integrity: composite FK `actions(user_id, currency) → accounts(user_id, currency)` enforces D2/D3 at the DB layer. Any attempt to insert an action for a non-existent account fails at the boundary before the service can corrupt audit history.

## Test user isolation

- Acceptance scenarios A–J use the spec's canonical `8|USDT|USD` / USD / 74322001 account. They verify spec compliance and MUST not be parameterised.
- All non-acceptance tests (validation matrix, edge cases, error paths, concurrency probes, dedupe, routing, BigInt overflow) seed their OWN isolated user via `resetDbForTest({ accountsToSeed: [{...}] })`. Pattern: at the top of each `describe` block, declare `const TEST_USER = \`<describe-name>-${Date.now()}\`` (or a `let probeUser` for tests that need a fresh user per test); per-describe `beforeEach`/`afterEach` for app lifecycle.
- Rationale: validation-test failures should signal validation bugs, not seed drift. Acceptance failures should signal spec-compliance bugs. Isolating users separates those failure modes cleanly. The pre-b4.1 setup had every non-acceptance test mutating or asserting against the canonical row, which made debugging confusing whenever a seed-related change rippled.
- Tests that NEED no seed (unknown-user lookups, routing-only checks) pass `accountsToSeed: []` — `resetDbForTest` truncates both tables and seeds nothing.
- Tests that need MULTIPLE accounts (e.g., canonical seed AND a low-balance probe) pass both to `accountsToSeed`. Concurrency probes use `\`probe-<scope>-${Date.now()}-${Math.floor(Math.random()*1e6)}\`` to avoid collisions between rapid re-runs.
- File parallelism stays off (see [[bugs#BUG-5]]); isolation removes the SHARED-ROW race, but the cost of running 6 spec files serially (~4s) is negligible.

## Test database isolation

- Tests use a SEPARATE Postgres instance from dev/prod — `db_test` service in docker-compose, host port **5434**, database **`yeet_test`**, ephemeral `tmpfs` volume.
- The env var `DATABASE_URL_TEST` points at the test DB; `DATABASE_URL` points at the dev DB. Production sets `DATABASE_URL` to the production DB.
- Tests resolve the test URL EXPLICITLY via `testDatabaseUrl()` (from `test/fixtures/db-reset.ts`). Every integration test reads `process.env.DATABASE_URL_TEST` directly and passes it to `resetDbForTest({ databaseUrl })` and `buildApp({ db: { databaseUrl } })`. There is NO process-wide redirect of `DATABASE_URL`.
- `test/global-setup.ts` (vitest `globalSetup`) runs once per suite: validates `DATABASE_URL_TEST` exists + looks like a test target, then applies pending migrations to the test DB. No manual `npm run db:migrate:test` needed before `npm test`. This is the ONLY env validation point — there is no per-file setup file.
- `resetDbForTest` has a defense-in-depth guard: refuses unless the URL looks local + contains `_test`. The signature requires `databaseUrl` explicitly — no ambient env reads inside the fixture.
- `resetDbForTest` truncates BOTH `actions` AND `accounts`, then plain-INSERTs the seed accounts. No `onConflictDoUpdate` (the table is empty after truncate). Guarantees every test starts with zero leftover state — no `probe-*` or `nobody-*` rows accumulate across runs.
- Both schemas (dev + test) must stay in sync. After `drizzle-kit generate`, run BOTH `npm run db:migrate` (dev) AND `npm run db:migrate:test` (test). global-setup re-applies on every run as a safety net.
- Rationale: explicit > implicit. A reader of a test file sees the URL being passed; no magic redirect to track. The cost of TRUNCATE against prod is catastrophic, so triple isolation stays (separate container, separate URL, fixture refuses by default).

## Error handler

- One consolidated `setErrorHandler` lives in `src/plugins/error-handler.ts`, fp-wrapped; `src/server.ts` registers it AFTER plugins that throw (db, hmac) but before routes can reply to clients.
- Plugins must NEVER call `setErrorHandler` themselves. Throw plain `Error` with `statusCode` (auth: 403) or a `DomainError` subclass (business rules) and let the consolidated handler shape the response.
- Mapping rules (full surface in "Structured-envelope discipline" below — keep the two in sync):
  - `statusCode === 403` → empty `text/plain` body (HMAC contract) — the ONLY non-`{code,message}` response; MUST stay the first branch
  - `instanceof DomainError` → `{ code, message }` at `httpStatusForCode(code)`: 100/204/206 → 400, 103/200/201/202 → 422, 205 → 415 (**103 → 422 since [[decisions#D47]]** — was 404; the old 404 envelope-collided with route-miss 404s)
  - everything else (non-domain, non-403) → the consolidated handler normalizes to `{ code, message }` with a synthetic `code` = HTTP status (route-miss/unknown-method → `{code:404,…}` via `setNotFoundHandler`; 5xx message-scrubbed). **Never `reply.send(err)`** — that re-leaks the Fastify `{statusCode,error,message}` shape (the BUG-6/7/9 regression closed by [[decisions#D47]] §2)
- `httpStatusForCode` lives in the same plugin and switches on the values from `models/errors.ts`'s `ErrorCode` frozen object. Use an exhaustive `switch` with a `never` guard — TypeScript will fail at compile time if a new `ErrorCode` is added without mapping, preventing silent 500s.
- Within-request duplicate `action_id` is caught at the route layer (`src/routes/process.route.ts`) BEFORE the service runs. Throws `DuplicateActionIdError` (code 200 / HTTP 422) — see [[decisions#D20]]. Service stays focused on atomic batches of distinct actions; route-layer dedupe keeps the contract clean. Cross-request idempotency arrives in b6.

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
- Wire-side `Amount` schemas use `Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })` — anything beyond `2^53 - 1` loses precision in `JSON.parse` and would silently miscalculate the funds check.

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

## Boundary observability for unit tests

When a service's contract is "do NOT call helper X in scenario Y", the service must enforce that at its OWN call site — never rely on the helper's internal short-circuit. A unit test's mocked helper (`vi.fn()`) does not replicate the real helper's "early return on empty/no-op" logic, so calling `helper(emptyOrNoop)` from the service still registers as a spy invocation and fails `expect(mock).not.toHaveBeenCalled()`.

Example: `wallet.service.ts` wraps the rollback transition in `if (applies.length > 0) await markRolledBack(tx, …)`. The repo's own `if (actionIds.length === 0) return` makes the guard redundant in production, but the service-level guard makes "no rollback transition happened" assertable in the unit tests' reject paths (201/202/D28). See [[bugs#BUG-8]].

Rule of thumb: anywhere a unit test asserts a boundary fn was NOT called, the service owns that guard — not the mock, not the real fn's internal early-return.

## Structured-envelope discipline (every error is `{code,message}` except 403)

Every error the API emits is the `{code,message}` envelope. Domain failures go through the consolidated `setErrorHandler` as a `DomainError` → `{code,message}` at the `httpStatusForCode`-mapped status. **Phase d 2/3 ([[decisions#D47]] §2) closed the BUG-6/BUG-7/BUG-9 class:** `setErrorHandler` ALSO normalizes every non-domain, non-403 error to the same `{code,message}` shape, and a global `setNotFoundHandler` does the same for route-miss/unknown-method. The synthetic `code` = the HTTP status (NOT a new `ErrorCode` — the domain set stays 100/103/200/201/202/204/205/206; domain vs synthetic is disambiguated by range/context). The ONLY deliberate exception is HMAC-auth failure (403, empty body — spec contract, [[bugs#BUG-1]]); it MUST stay the first branch. Content-type-parser errors DO route through `setErrorHandler` (pass the error to the parser's `done` callback).

**Normalized surface (BUG-9 CLOSED, [[decisions#D47]] §2).** Every path below now emits `{code,message}` (synthetic `code` = HTTP status):

- **schema-validation 400 / invalid-JSON 400 / invalid-cursor 400** → `{code:400, message:<safe Fastify/parser text>}`.
- **body-limit 413** (`FST_ERR_CTP_BODY_TOO_LARGE`, rejected before parser/HMAC/schema — [[decisions#D42]]; `limits.spec.ts → production_body_limit_boundary`) → `{code:413, message}`.
- **route-miss 404 / unregistered-method** → the global `setNotFoundHandler` → `{code:404, message:"Route not found"}`.
- **unexpected 5xx** — any non-`DomainError`: the audit-4 M2 **message scrub is preserved** (raw pg constraint/table names + post-commit `internal:` guard strings never reach the client) — ONLY the envelope shape changed → `{code:500, message:"Internal Server Error"}`. Real error still logged at error level.
- **403 HMAC-auth failure** — the single deliberate non-`{code,message}` exception: empty body (spec contract, [[bugs#BUG-1]]); first branch in the handler.

When adding any new *domain* failure path, throw/`done(...)` a `DomainError` subclass with a reserved `ErrorCode`; the `httpStatusForCode` exhaustive `never` guard then compile-forces a status mapping. Non-domain 4xx/5xx need no `ErrorCode` — the handler synthesizes `code` from the HTTP status. Never reintroduce a raw `reply.send(err)` (that re-leaks the Fastify `{statusCode,error,message}` shape — the BUG-6/7/9 regression).

---

## RTP report endpoints (phase e — [[decisions#D44]])

Read-only aggregate endpoints. Follow these:

- **Position-only keyset cursor.** The cursor encodes ONLY the keyset position — `(user_id, currency)`, base64-JSON `{ "u", "c" }`, server-controlled/client-opaque. `from`/`to`/`currency`/`user_ids`/`limit` travel in the request body on EVERY page (Stripe/GitHub/AWS/GraphQL-Relay convention). Never encode filters in the cursor. Predicate: `WHERE (user_id, currency) > ($cu, $cc) AND created_at >= $from AND created_at < $to [AND …]`. Sequential next-page only; the `(user_id, currency)` GROUP-BY key is inherently duplicate/skip-safe.
- **Time-value validation = service entry, single error class.** All time-value checks (`new Date()`+`Number.isNaN`, the strict calendar-field guard `assertRealCalendarDate`, `from >= to`, range > `RTP_MAX_RANGE_DAYS`) run at the **service entry** — the first statement of `computeRtpUsers`/`computeRtpCasino`, pre-DB. Functionally route-equivalent (no DB cost on bad input) but lives in the service to keep the route a thin pass-through and `validateTimeRange` a pure unit-testable helper. **Deliberately *unlike* `/process`'s `DuplicateActionIdError`/`AmountSumOverflowError`** (genuinely route-layer per D20/D34) — a conscious testability trade-off, not a pattern miss. One throw site → `InvalidTimeRangeError` (code 206 → 400), one generic message, no sub-case oracle ([[decisions#D5]]/[[decisions#D35]]).
- **`rtp` is computed in SQL, never in the service.** `ROUND(COALESCE(SUM(amount) FILTER (WHERE win∧applied), 0) / NULLIF(SUM(amount) FILTER (WHERE bet∧applied), 0), 4)::float8`. `SUM(bigint)` is `numeric` in PG → exact ratio; `NULLIF` on the **denominator** gives the spec's `null`-on-zero for free; `COALESCE` on the **numerator** makes bets-but-no-wins → `rtp:0.0` (NOT `null` — `null` is reserved for a zero denominator). Full rationale: [[decisions#D44]] §7. No `Number(bigint)/Number(bigint)` two-step.
- **Half-open window `[from, to)`.** `created_at >= $from AND created_at < $to`. `from`/`to` ISO-8601 with a mandatory explicit offset (regex `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$`), naive timestamps rejected.
- **No `response` schema** (same reason as `/process`: would bypass `stringifyWithBigInt` for the bigint sums). Body-validation only. Repo maps Drizzle `SUM`/`COUNT` (string|null) → `bigint`, SQL `COALESCE(...,0)`.
- **Layout:** RTP DB access lives in `db/actions.repository.ts` (`findRtpByUser`/`findRtpCasino`) — one-file-per-table; NO `db/rtp.repository.ts`.
- **Currency is case-sensitive, never normalized** (parity with `/process`). A requested-but-inactive user is omitted, not zero-filled (natural `GROUP BY`).

---

## RTP scheduled rollup (phase f — [[decisions#D46]])

Pre-aggregates the seek-less full-window RTP scans into per-`(scope, currency, UTC-hour-bucket)` rollup rows so casino / unfiltered-per-user reads become O(buckets). Reusable patterns:

- **Single-writer worker + advisory-xact-lock.** The refresh runs inside ONE Postgres tx that first does `pg_try_advisory_xact_lock(key)`. xact-scoped ⇒ auto-released on commit/rollback (crash-safe, no manual unlock). On contention the design **skips this run** (returns `skipped:true`, cutoff untouched) and retries next interval — chosen over block-and-wait so a stuck/slow writer never queues ticks. A fixed distinct integer key (`RTP_REFRESH_ADVISORY_LOCK_KEY`) is the multi-instance singleton guarantee.
- **Recompute-overwrite, never additive deltas** ([[decisions#D46]] amendment pt 1). Per affected `(user, currency, bucket)` cell, recompute ALL metrics from raw `actions` ground truth and `INSERT … ON CONFLICT DO UPDATE` (overwrite). Idempotent ⇒ worker re-runs / overlapping windows / crash recovery / cross-bucket-rollback corrections can never corrupt a total; eliminates the additive-rollback-correction double-count class. `rounds = COUNT(DISTINCT game_id)` is non-additive so recompute is mandatory anyway; extending it to the cheap SUMs is free. Affected-key set is bounded per tick (chunked `BACKFILL_CHUNK_DAYS` for the one-shot backfill). The `HAVING COUNT(*) FILTER (status IN applied/rolled_back AND action_type IN bet/win) > 0` mirrors the raw query's row predicate so the rollup never materialises a phantom-zero group ([[decisions#D46]] amendment pt 3 / [[decisions#D44]] §16).
- **Read-overlay tiling (interior + edge + recency).** `sliceRtpWindow` ([[decisions#D46]] amendment pt 4) splits the half-open `[from,to)` window into pairwise-disjoint slices that tile it exactly: **interior** whole UTC-hour buckets fully ≤ cutoff (served from the rollup, cheap) + **≤2 partial edge buckets** + **recency** (`created_at > cutoff`, not-yet-rolled-up) — edge/recency served raw from `actions`. The combine-query SUMs the parts and computes `rtp` in SQL with the same `ROUND/COALESCE/NULLIF` as the raw query ⇒ bit-equal. `backfilled` is a **master switch**: while false every read raw-falls-back (identical to pre-D46 — keeps the suite green; worker default-disabled in tests).
- **Worker lifecycle: `running` / `inFlight` / `stopped`.** `setInterval` (unref'd) guarded by a `running` re-entrancy flag — a tick that fires while the previous refresh (or the boot backfill) is in flight early-returns the in-flight promise instead of overlapping. `inFlight` always references the one true refresh (the `running` guard guarantees ≤1). `onClose` (registered at root AFTER the db plugin so it tears down BEFORE pool.end) sets `stopped`, clears the interval, and `await inFlight` so a mid-tx tick finishes on the still-open pool. Boot backfill is awaited in `onReady`; the `!stopped` re-check after it guards the close-during-backfill race. The worker is **default-DISABLED** (`rtpWorker.enabled` — only the production entrypoint enables it); `safetyMargin > 0` is the only boot invariant ([[decisions#D46]] amendment pt 2, NOT the plan's `margin >= statement_timeout` defect).
- **Single-sourced bucket expression (reconciliation gate).** The UTC-hour-start instant MUST be byte-identical across three sites or the overlay silently double-counts/drops a boundary bucket: the worker's `date_trunc('hour', col AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'` (single-sourced as `hourBucket`, reused at all four bucket-deriving sites), the slice helper's epoch-floor `Math.floor(ms / BUCKET_MS) * BUCKET_MS` (`RTP_BUCKET_SECONDS = 3600`), and the overlay's `bucket >= $start AND bucket < $end`. They are provably equal: the Unix epoch is on a UTC hour boundary and UTC has no DST, so flooring to a 3600 s multiple ≡ `date_trunc('hour')`. Sub-hourly (Option F) is a **code-only** fallback — the constant AND the worker `date_trunc` unit change together, never config (mirrors the `RTP_METRIC_COLS_*` single-source discipline). The cross-bucket residual (`rounds` non-additive when the SAME `game_id` is reused across buckets) is the documented `d1_cross_round_exploit` gap, pinned by `s24`/`s24b`, zero in all normal play ([[decisions#D46]] amendment pt 5).
- **Cross-page consistency is per-page, not transactional** — documented behavior, not a bug (see [[decisions#D44]] §11).