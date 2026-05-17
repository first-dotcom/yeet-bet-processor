# Code Patterns

Patterns adopted in this codebase. Follow these. Deviate only with strong reason and add the new pattern here.

---

## Canonical walk (wire-shape-correct — authoritative; see [[decisions#D38]], [[decisions#D39]], [[decisions#D40]])

Authoritative for bet+win (b4-redux) and rollback (b5-redux). The "Rollback handling", "Pre-rollback handling", and "Three-way action union" sections below are the active versions ([[decisions#D40]]).

**Wire shape.** Request envelope: `{ user_id, currency, game?, game_id?, finished?, actions? }`. `game`/`game_id` are envelope-level, REQUIRED when `actions` present; `finished` is envelope-level and OPTIONAL (D39 — absent ⇒ persisted `null`; audit metadata only, no gating — "a HINT, not a STATE"). bet/win action = `{ action:'bet'|'win', action_id, amount }` (no per-action game_id/finished). No `actions` (or empty) ⇒ balance lookup → `{ balance }`. Success-with-actions response (exact field order): `{ game_id, transactions:[{action_id, tx_id}], balance }` — no `status` on the wire. `game_id` is opaque **text**, not a UUID.

**Service (one `db.transaction`):** `findForUpdate` (→ `account_not_found`); `preBatchBalance = balance`. **Classifier:** one `findActionsByIds` (`inArray`) SELECT; per action → `NEW` | `REPLAY(storedRow)` (payload-identity on `(userId,currency,actionType,amount,originalActionId)` — cross-type same-`action_id` → mismatch) | `PAYLOAD_MISMATCH`. Any mismatch → `{kind:'idempotency_conflict'}` (route throws OUTSIDE tx → 422/code 200). **Pass 1** (funding gate): `Σ amount` over `NEW ∧ action==='bet'` only; wins/replays contribute 0 (D21-amended — a settlement credit never extends wager capacity). `> preBatchBalance` → all NEW rows `rejected`/100 → `insufficient_funds`. **Pass 2** (request order, atomic): running from `preBatchBalance`, NEW bet `−amount`, NEW win `+amount`, REPLAY 0; explicit per-type branch (no bare `else` — rollback must not fall into the win path); floor `<0` ⇒ same as Pass 1 fail (only a bet can trip it). **Then the D39 balance-range guard, BEFORE any write:** `running > MAX_SAFE` → `{kind:'balance_overflow'}` (nothing persisted — a post-write check would poison the account with an unrenderable balance). Else persist NEW rows only (`applyTx:true`); echo REPLAY rows verbatim; `updateBalance` iff running changed. The ONLY in-tx throw is the cross-account `23505`/`actions_pkey` race (pg auto-aborts) → re-throw `IdempotencyConflictError`. Return-result-object everywhere else (audit/rejected rows must commit).

**Sum-overflow (route, pre-service):** `totalBet`/`totalWin` summed separately; either `> MAX_SAFE` → `AmountSumOverflowError` (400/code 204; broadened message "Sum or resulting balance exceeds MAX_SAFE_INTEGER", D39).

**Envelope (C4):** PAYLOAD_MISMATCH/23505 → 422 `{code:200}`; Pass1/Pass2 fail → 4xx `{code:100}` (no transactions); `balance_overflow` or per-type sum overflow → 400 `{code:204}` (nothing persisted); pass + ≥1 NEW applied or ≥1 REPLAY non-rejected → 200 `{game_id,transactions,balance}`; all-REPLAY all-`rejected` → cached rejection `{code,message}`.

---

## HMAC verification

- Lives inside `fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)` — NEVER in `onRequest`/`preValidation` (raw bytes unavailable / lost).
- Pure HMAC helpers in `src/lib/hmac.ts` (no Fastify import); thin Fastify wrapper in `src/plugins/hmac.ts`, `fastify-plugin`-wrapped so the parser + error handler apply globally.
- Plugin calls `removeAllContentTypeParsers()` first (kills Fastify's default text/plain parser too — without this the HMAC layer is bypassable by a text/plain body, [[decisions#D24]]), then installs the application/json HMAC parser, then a catch-all `addContentTypeParser('*')` that rejects every other content-type with HTTP 415 → `{code:205}` (`UnsupportedMediaTypeError`, [[decisions#D35]]) — closes the non-JSON HMAC-bypass gap.
- Plugin takes `secret` via options (`{ secret: string }`); server.ts passes `config.HMAC_SECRET`. Keeps the plugin pure/testable.
- `crypto.timingSafeEqual` with a length pre-check (the fn throws on length mismatch — pre-check makes it safe). `Authorization` header redacted from Pino logs.
- 403 empty-body invariant: the HMAC plugin throws `Error` with `statusCode: 403`; the global error handler maps any 403 to an empty body ([[bugs#BUG-1]]).
- Body to `verifyHmac` is the raw `Buffer` — never `JSON.parse(body)` round-tripped (spec §8 proves whitespace changes the digest).

## Transactional batch processing

Any request mutating state across multiple rows uses the **return-result-object** pattern, NOT throw-inside-tx:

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

Why: Drizzle rolls the ENTIRE callback back if you throw inside, which would wipe a rejected-action's audit INSERT and break [[decisions#D8]] replay. The discriminated `TxResult` keeps the service pure (returns data); the route translates to HTTP. `kind: '…' as const` is needed for TS union narrowing.

**Post-commit assertions outside the tx ([[bugs#BUG-11]] / [[decisions#D43]] sub-decision 5).** Defensive invariant checks must NOT live in the tx callback (a throw there wipes the audit/rejection INSERTs). The tx returns a `TxCommitted` intermediate (`{kind:'committed', balance, verdicts, insertedRows}`); the response builder and its `internal:` assertions run post-commit, so a defensive throw aborts the request (→ 500, message-scrubbed per [[bugs#BUG-13]]) without un-committing rows. Only the `23505/actions_pkey` race throws in-tx (pg already auto-aborted) → `IdempotencyConflictError`.

Lock: `tx.select().from(accounts).where(...).for('update').limit(1)` — pessimistic row lock serialising concurrent writers per account row. Sufficient for the b3 and b4 mixed-batch concurrency probes (no double-counting under 10 parallel POSTs).

`finished: boolean | null` (nullable bool) — preferred over text-encoded; spec §2.1 doesn't pin persistence semantics, so use the natural type.

### Rollback handling (b5-redux — active; [[decisions#D40]])

Rollback classification is FUSED into the in-request-order resolution walk — NOT a pre-pass (in-batch sibling resolution is order-dependent). bet/win classification stays the pre-pass (NEW/REPLAY/MISMATCH by action_id; rollback identity = `original_action_id`, amount excluded as server-derived). The walk maintains `inBatchTargets` (action_id → effective `{actionType,amount,scope,status}`; a NEW bet/win registers `applied`; an applied rollback overlays its **target** as `rolled_back` **and** registers its **own** `action_id` as `{actionType:'rollback',status:'applied'}` so a same-batch rollback-of-that-rollback classifies **201** at any chain depth — [[bugs#BUG-12]] / [[decisions#D43]] sub-decision 6) and `inBatchPendingClaims` (original_action_ids a same-batch pre-rollback claimed).

State machine canonical order, per NEW rollback (`classifyRollback`): target not found → (`hasPendingClaim` ? reject **202** : `pre_pending`) → scope mismatch reject **202** [D26] → `target.actionType==='rollback'` reject **201** → `target.status≠'applied'` reject **202** → applied: delta = `+target.amount` (bet) | `−target.amount` (win), queue target for `markRolledBack`. The order prevents a cross-account state-enumeration oracle. Runs ONLY for NEW verdicts — a replayed rollback is echoed by the classifier, never re-evaluated.

All rollback rows persist a fresh `tx_id` (Q1) EXCEPT 201/202 `rejected` rows (`tx_id` null, [[decisions#D8]]). Applied rollback persists the **TARGET's** amount; pre_pending/rejected persist amount NULL; `original_action_id` set on every rollback row (CHECK `chk_rollback_has_original_action_id`).

Pass 1 = Σ over NEW **applied bets** only (rollback credits/debits and matched-noop bets NEVER raise the funding gate — extends the [[decisions#D21]]-amended anti-abuse line). Pass 2 walks per-action deltas in request order; a rollback-of-win debit can trip the non-negative floor, a credit cannot. Persist order: insert NEW rows → `markRolledBack(targetIds)` (so a same-batch sibling target exists as `applied` before the `WHERE status='applied'` transition) → `updateBalance`. The service guards `if (targetIds.length>0) markRolledBack(...)` ([[bugs#BUG-8]]).

## Pre-rollback handling (b5-redux — active; [[decisions#D40]])

The bet/win noop check runs BEFORE Pass 1 (a matched-noop is excluded from `totalBet`). Match sources: (a) committed `pre_rollback_pending` rows whose `originalActionId == bet/win.action_id`, **scope-matched** to `(userId,currency)` via `findPendingPreRollbacksForActionIds` (a stray pre-rollback in another account does NOT suppress this bet); (b) an in-batch pending claim from an earlier same-batch rollback. A match → status `noop_matched_pre_rollback`, real amount, `originalActionId` NULL, fresh `tx_id`, delta 0; the pending row stays `pre_rollback_pending` forever ([[decisions#D9]]). The `FOR UPDATE` lock + in-tx ordering closes the bet-applies-then-rollback-sees-applied race (`H3_parallel_rollback_and_bet_same_action_id_one_wins`).

**D30.5:** matched-noop is a non-event — it persists as `noop_matched_pre_rollback` even when a sibling fails Pass 1/Pass 2 (a non-event cannot be rejected for insufficient funds). The ONLY exception is `balance_overflow` (204), a pre-write guard that persists nothing (D30.5 is scoped to funding/floor code 100, not overflow).

One widened `findActionsByIds` SELECT (incoming ids ∪ rollback original ids) serves the classifier AND rollback target resolution; one batched `findPendingPreRollbacksForActionIds` serves the bet/win noop check AND the rollback D30-item-3 check. +1 SELECT vs b4-redux, batched (not N+1).

## Three-way action union (b5-redux — active; [[decisions#D40]])

`ActionSchema = Type.Union([Bet, Win, Rollback])`. TypeBox `Type.Union` → JSON-Schema `anyOf`; the three branches are disjoint by the `action` literal and each is `additionalProperties:false`. Under the project Ajv config (`removeAdditional:false, coerceTypes:false, allErrors:false`) a valid action matches exactly one branch; any unknown field/type fails all three → HTTP 400. No Ajv `discriminator`/`oneOf` needed. Rollback wire shape = 3 fields ONLY (`action, action_id, original_action_id`) — no amount/game_id/finished ([[decisions#D31]]). Internal `Action` widened to `BetAction | WinAction | RollbackAction`; the route maps via a 3-way ternary.

## Wire-input normalization (route boundary — [[bugs#BUG-10]] / [[decisions#D43]] sub-decision 1)

- `action_id` and `original_action_id` are `.toLowerCase()`-normalized at the **single route-ingest chokepoint** (`process.route.ts`). Every downstream lookup, comparison, and stored row uses one canonical lowercase form.
- Rationale: RFC 4122 §3 mandates receivers accept any hex case; Postgres canonicalizes the `uuid` column to lowercase. Without ingest normalization an uppercase id never matches the stored row → 500 (or, for rollback, *silent* mis-resolution).
- Do NOT tighten the `Uuid` regex to lowercase-only — RFC 4122 forbids rejecting uppercase on receipt. Normalization is a route-layer transform, not a validation rule.
- Deliberate asymmetry: the **HMAC digest** is lowercase-only and rejected if uppercase ([[decisions#D43]] sub-decision 12) — `digest('hex')` has one canonical form and no standard mandates case-insensitive receipt, unlike RFC 4122 for UUIDs.
- General rule: normalize externally-supplied identifiers once, at the boundary, before any map key or DB predicate — never ad hoc downstream.

## Database access

- All writes inside a Postgres transaction, READ COMMITTED; `SELECT ... FOR UPDATE` on `accounts(user_id, currency)` for any balance-touching write.
- All SQL via Drizzle (parameterized, never string-concatenated). Repository pattern: one file per table in `src/db/*.repository.ts`. Services depend on repositories, never import Drizzle/pg directly.
- `src/db/client.ts` exports `Db = NodePgDatabase` and `makeDb({ connectionString, max?, min? }): { db, pool }` — used by the Fastify db plugin and standalone scripts.
- `src/plugins/db.ts` is `fp`-wrapped, async: constructs the pool via `makeDb`, issues `SELECT 1` to fail fast on bad credentials, decorates `fastify.db`/`fastify.pool`, registers an `onClose` calling `pool.end()`.
- Repositories: pure functions taking `db: Db` first; return plain TS objects (never raw Drizzle row types).
- Composite FK `actions(user_id, currency) → accounts(user_id, currency)` enforces D2/D3 at the DB layer — an action for a non-existent account fails at the boundary before the service can corrupt audit history.

## Test user isolation

- Acceptance scenarios A–J use the spec's canonical `8|USDT|USD` / USD / 74322001 account and MUST NOT be parameterised (they verify spec compliance).
- All non-acceptance tests seed their OWN isolated user via `resetDbForTest({ accountsToSeed: [{...}] })`. Pattern: per-`describe` `const TEST_USER = \`<describe>-${Date.now()}\`` (or a `let probeUser` per test); per-describe `beforeEach`/`afterEach` for app lifecycle.
- Rationale: validation failures should signal validation bugs, not seed drift; acceptance failures should signal spec bugs. Isolating users separates those failure modes (pre-b4.1, every non-acceptance test mutated the canonical row → confusing seed-related debugging).
- No-seed tests pass `accountsToSeed: []`. Multi-account tests pass all needed. Concurrency probes use `\`probe-<scope>-${Date.now()}-${rand}\``.
- File parallelism stays off ([[bugs#BUG-5]]); isolation removes the SHARED-ROW race, serial spec files cost ~4s (negligible).

## Test database isolation

- Tests use a SEPARATE Postgres instance — `db_test` (host port **5434**, db **`yeet_test`**, ephemeral `tmpfs`). `DATABASE_URL_TEST` points at it; `DATABASE_URL` points at dev/prod.
- Tests resolve the test URL EXPLICITLY via `testDatabaseUrl()` (`test/fixtures/db-reset.ts`) and pass it to `resetDbForTest({ databaseUrl })` and `buildApp({ db: { databaseUrl } })`. No process-wide `DATABASE_URL` redirect.
- `test/global-setup.ts` (vitest `globalSetup`) runs once per suite: validates `DATABASE_URL_TEST`, applies pending migrations to the test DB. The ONLY env validation point (no per-file setup).
- `resetDbForTest` has a defense-in-depth guard (URL must look local + contain `_test`; `databaseUrl` required, no ambient env reads) and TRUNCATEs both `actions` and `accounts` then plain-INSERTs seed accounts — every test starts with zero leftover state.
- After `drizzle-kit generate`, run BOTH `npm run db:migrate` (dev) AND `npm run db:migrate:test`. global-setup re-applies on every run as a safety net.
- Rationale: explicit > implicit; a TRUNCATE against prod is catastrophic, so triple isolation stays (separate container, separate URL, fixture refuses by default).

## Error handler

- One consolidated `setErrorHandler` in `src/plugins/error-handler.ts`, fp-wrapped; `server.ts` registers it AFTER plugins that throw (db, hmac) but before routes can reply.
- Plugins must NEVER call `setErrorHandler` themselves. Throw plain `Error` with `statusCode` (auth: 403) or a `DomainError` subclass and let the consolidated handler shape the response.
- Mapping (full surface in "Structured-envelope discipline" — keep in sync):
  - `statusCode === 403` → empty `text/plain` body (HMAC contract) — the ONLY non-`{code,message}` response; MUST stay the first branch.
  - `instanceof DomainError` → `{ code, message }` at `httpStatusForCode(code)`: 100/204/206 → 400, 103/200/201/202 → 422, 205 → 415 (**103 → 422 since [[decisions#D47]]** — was 404; the old 404 collided with route-miss 404s).
  - everything else (non-domain, non-403) → normalized to `{ code, message }` with synthetic `code` = HTTP status (route-miss/unknown-method → `{code:404}` via `setNotFoundHandler`; 5xx message-scrubbed). **Never `reply.send(err)`** — re-leaks the Fastify `{statusCode,error,message}` shape (the BUG-6/7/9 regression closed by [[decisions#D47]] §2).
- `httpStatusForCode` switches on `models/errors.ts`'s `ErrorCode` frozen object with an exhaustive `switch` + `never` guard — a new `ErrorCode` without a mapping fails compile (no silent 500s).
- Within-request duplicate `action_id` is caught at the route layer BEFORE the service runs → `DuplicateActionIdError` (code 200 / HTTP 422), [[decisions#D20]]. Cross-request idempotency ships in b3-redux ([[decisions#D38]]; b6 eliminated).

## BigInt reply serializer

- `src/lib/bigint-json.ts` exports `bigintReplacer` and `stringifyWithBigInt(payload)` — both throw `RangeError` outside `[MIN_SAFE_INTEGER, MAX_SAFE_INTEGER]`.
- `buildApp()` calls `app.setReplySerializer((p) => stringifyWithBigInt(p))` so `{ balance: bigint }` becomes `{ "balance": <number> }` on the wire.
- Routes do NOT declare a `response` schema for BigInt-bearing payloads — `fast-json-stringify` doesn't understand BigInt and would bypass the serializer. Body schemas only.
- The acceptance test asserts the EXACT serialized string `'{"balance":74322001}'` (not `toEqual`) — catches any quoting / scientific-notation regression.

## Schemas (TypeBox)

- Primitives in `src/schemas/common.ts` (`UserId`, `Currency`); per-endpoint composites in `src/schemas/<endpoint>.ts`, re-exporting both the schema and the `Static<typeof X>` type alias.
- Body validation only (see "BigInt reply serializer").
- Ajv in `buildApp()`: `removeAdditional: false, useDefaults: false, coerceTypes: false, allErrors: false` (all fail-loud — [[bugs#BUG-3]], [[decisions#D43]] sub-decision 11). With each schema's `additionalProperties: false`, unknown fields → 400 at the boundary.

## Money handling

- Postgres BIGINT; Drizzle `bigint({ mode: 'bigint' })`; BigInt throughout services + models; custom serializer at the response boundary.
- Aggregation via SQL `SUM(...)`, not `json_agg` + JS reduce (precision loss).
- Wire-side `Amount` = `Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })` — beyond `2^53-1` loses precision in `JSON.parse` and would miscalculate the funds check.

## Routes (thin)

- Validate (TypeBox) → call service → return. NEVER contain SQL, business logic, or HMAC code. One `*.route.ts` per endpoint.

## Services (business logic)

- No Fastify import. Pure functions / module exports taking deps (db, config) via args. Trivially unit-testable. Orchestrate model functions + repository calls.

## Models (pure)

- TypeScript types + pure functions on them. No imports from Fastify/db/services/routes. Example: `canAfford(account, amount): boolean`.

## Logging

- Pino structured JSON; `redact: ['req.headers.authorization']`. Levels: info (normal), warn (4xx), error (5xx). No `console.log` anywhere — Pino only (exceptions: `server.ts` pre-logger `ConfigError`, `db/client.ts` pool error, `config.ts` HMAC_SECRET advisory).

## Server / app factory

- `src/server.ts` exports `buildApp(opts): Promise<FastifyInstance>` — a pure factory; no `app.listen()` inside it.
- Entrypoint-gated boot at the bottom of `server.ts`: runs only when executed directly (`realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))`). Lets every integration test spin up an isolated app via `buildApp(...) + .inject()` — no port conflicts, no real socket.
- The entrypoint try/catch converts `ConfigError` → `process.stderr.write` → `process.exit(1)` — the only place outside Pino touching stdout/stderr. Detection uses `err.name === 'ConfigError'` (not class import — importing `config.ts` would re-trigger validation).

## Plugins and routes — always async

- All use `FastifyPluginAsync` (or `FastifyPluginAsyncTypebox` with TypeBox schemas). Never `FastifyPluginCallback`; never call `done()` for plugin completion.
- Rationale: most plugins eventually need async work; a uniform async signature removes the forgot-`done()` silent-hang risk. `fp()` wraps async signatures unchanged. Parser callbacks inside `addContentTypeParser` (e.g. `parseDone`) are the parser's local API and stay callback-style — not the plugin completion signal.

## Logger configuration

- Pino redact must apply to every logger instance built in `buildApp()`, not just the production entrypoint. `buildApp()` merges `'req.headers.authorization'` into any user-supplied logger config via `withAuthRedact`:
  - `false | undefined` → `false` (silent)
  - `true` → `{ redact: ['req.headers.authorization'] }`
  - already-constructed Pino instance (has `.child`) → returned as-is
  - options object → existing array `redact` merged with the auth path; non-array `redact` (Pino's `{paths,censor,remove}` form) intentionally replaced (out of scope)
- "Secret not in log output" tests use `buildApp({ logger: { level: 'trace', stream } })` with a captured `Writable` — same redaction pipeline as production.

## Tests

- Vitest runner; fast-check for property tests. Unit `test/unit/` mirrors `src/`; integration `test/integration/` uses Fastify `.inject()` (no real socket), building its own instance via `buildApp({ secret, logger })`.
- Pino capture: `logger: { level: 'trace', stream }` with a custom `Writable` (assert secrets never appear in logs).
- Fixtures in `test/fixtures/`. File names `<name>.spec.ts`. describe + test titles in snake_case for grep-ability.

## Naming conventions

- File suffixes: `.route.ts`, `.service.ts`, `.repository.ts`, `.spec.ts`. DB tables snake_case plural; columns snake_case. TS types PascalCase singular. Error codes: integer constants in a frozen object.

## Boundary observability for unit tests

When a service's contract is "do NOT call helper X in scenario Y", the service enforces that at its OWN call site — never rely on the helper's internal short-circuit. A mocked helper (`vi.fn()`) does not replicate the real helper's early-return, so `helper(emptyOrNoop)` still registers a spy call and fails `expect(mock).not.toHaveBeenCalled()`. Example: `wallet.service.ts` wraps the rollback transition in `if (applies.length > 0) await markRolledBack(...)`. Redundant in production, but makes "no rollback transition happened" assertable. See [[bugs#BUG-8]].

## Structured-envelope discipline (every error is `{code,message}` except 403)

Every error the API emits is `{code,message}`. Domain failures route through `setErrorHandler` as a `DomainError` → `{code,message}` at the `httpStatusForCode`-mapped status. **Phase d 2/3 ([[decisions#D47]] §2) closed the BUG-6/7/9 class:** `setErrorHandler` ALSO normalizes every non-domain, non-403 error to the same shape, and a global `setNotFoundHandler` does the same for route-miss/unknown-method. Synthetic `code` = the HTTP status (NOT a new `ErrorCode` — the domain set stays 100/103/200/201/202/204/205/206; domain vs synthetic disambiguated by range/context). The ONLY deliberate exception is HMAC-auth failure (403, empty body — spec contract, [[bugs#BUG-1]]); it MUST stay the first branch. Content-type-parser errors DO route through `setErrorHandler`.

Normalized surface (every path emits `{code,message}`, synthetic `code` = HTTP status):

- schema-validation 400 / invalid-JSON 400 / invalid-cursor 400 → `{code:400, message:<safe Fastify/parser text>}`.
- body-limit 413 (`FST_ERR_CTP_BODY_TOO_LARGE`, rejected before parser/HMAC/schema — [[decisions#D42]]) → `{code:413, message}`.
- route-miss 404 / unregistered-method → `setNotFoundHandler` → `{code:404, message:"Route not found"}`.
- unexpected 5xx → message scrub preserved (raw pg names + post-commit `internal:` strings never reach the client) → `{code:500, message:"Internal Server Error"}`; real error still logged at error level.
- 403 HMAC-auth failure → empty body (the single deliberate exception; first branch).

New *domain* failure paths: throw/`done(...)` a `DomainError` with a reserved `ErrorCode`; the `httpStatusForCode` `never` guard compile-forces a mapping. Non-domain 4xx/5xx need no `ErrorCode`. Never reintroduce `reply.send(err)`.

---

## RTP report endpoints (phase e — [[decisions#D44]])

Read-only aggregate endpoints:

- **Position-only keyset cursor.** The cursor encodes ONLY position — `(user_id, currency)`, base64-JSON `{ "u", "c" }`, server-controlled/client-opaque. `from`/`to`/`currency`/`user_ids`/`limit` travel in the body on EVERY page (Stripe/GitHub/AWS/GraphQL-Relay convention). Predicate: `WHERE (user_id, currency) > ($cu, $cc) AND created_at >= $from AND created_at < $to [AND …]`. Sequential next-page only; the `(user_id,currency)` GROUP-BY key is duplicate/skip-safe.
- **Time-value validation = service entry, single error class.** All checks (`new Date()`+`Number.isNaN`, the strict calendar guard `assertRealCalendarDate`, `from >= to`, range > `RTP_MAX_RANGE_DAYS`) run at the service entry, pre-DB. Functionally route-equivalent (no DB cost on bad input) but in the service to keep the route a thin pass-through and `validateTimeRange` a pure unit-testable helper — a conscious testability trade-off, deliberately *unlike* `/process`'s route-layer `DuplicateActionIdError`/`AmountSumOverflowError`. One throw site → `InvalidTimeRangeError` (code 206 → 400), one generic message, no sub-case oracle ([[decisions#D5]]/[[decisions#D35]]).
- **`rtp` computed in SQL, never in the service.** `ROUND(COALESCE(SUM(amount) FILTER (WHERE win∧applied), 0) / NULLIF(SUM(amount) FILTER (WHERE bet∧applied), 0), 4)::float8`. `SUM(bigint)` is `numeric` → exact ratio; `NULLIF` on the denominator gives spec `null`-on-zero free; `COALESCE` on the numerator makes bets-but-no-wins → `0.0` (not `null` — reserved for zero denominator). Full rationale: [[decisions#D44]] §7.
- **Half-open window `[from, to)`.** `created_at >= $from AND created_at < $to`. `from`/`to` ISO-8601 with a mandatory explicit offset (regex `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$`); naive timestamps rejected.
- **No `response` schema** (would bypass `stringifyWithBigInt` for the bigint sums). Repo maps Drizzle `SUM`/`COUNT` (string|null) → `bigint`, SQL `COALESCE(...,0)`.
- **Layout:** RTP DB access in `db/actions.repository.ts` (`findRtpByUser`/`findRtpCasino`) — one-file-per-table; NO `db/rtp.repository.ts`.
- **Currency is case-sensitive, never normalized** (parity with `/process`). A requested-but-inactive user is omitted, not zero-filled (natural `GROUP BY`).

---

## RTP scheduled rollup (phase f — [[decisions#D46]])

Pre-aggregates the seek-less full-window RTP scans into per-`(scope, currency, UTC-hour-bucket)` rollup rows so casino / unfiltered-per-user reads become O(buckets):

- **Single-writer worker + advisory-xact-lock.** The refresh runs in ONE Postgres tx that first does `pg_try_advisory_xact_lock(key)` — xact-scoped, auto-released on commit/rollback (crash-safe). On contention it **skips this run** (`skipped:true`, cutoff untouched) and retries next interval — chosen over block-and-wait so a stuck writer never queues ticks. A fixed integer key (`RTP_REFRESH_ADVISORY_LOCK_KEY`) is the multi-instance singleton guarantee.
- **Recompute-overwrite, never additive deltas** ([[decisions#D46]] amendment pt 1). Per affected `(user, currency, bucket)` cell, recompute ALL metrics from raw `actions` ground truth and `INSERT … ON CONFLICT DO UPDATE`. Idempotent ⇒ re-runs / overlapping windows / crash recovery / cross-bucket-rollback corrections can never corrupt a total; eliminates the additive-rollback double-count class. `rounds = COUNT(DISTINCT game_id)` is non-additive so recompute is mandatory anyway; extending it to the SUMs is free. Affected-key set bounded per tick (chunked `BACKFILL_CHUNK_DAYS` for the one-shot backfill). `HAVING COUNT(*) FILTER (status IN applied/rolled_back AND action_type IN bet/win) > 0` mirrors the raw query's row predicate so the rollup never materialises a phantom-zero group ([[decisions#D46]] amendment pt 3 / [[decisions#D44]] §16).
- **Read-overlay tiling (interior + edge + recency).** `sliceRtpWindow` splits the half-open `[from,to)` window into pairwise-disjoint slices that tile it exactly: **interior** whole UTC-hour buckets fully ≤ cutoff (from the rollup) + **≤2 partial edge buckets** + **recency** (`created_at > cutoff`) — edge/recency served raw from `actions`. The combine-query SUMs the parts and computes `rtp` in SQL with the same `ROUND/COALESCE/NULLIF` ⇒ bit-equal. `backfilled` is a **master switch**: while false every read raw-falls-back (identical to pre-D46 — keeps the suite green; worker default-disabled in tests).
- **Worker lifecycle: `running` / `inFlight` / `stopped`.** `setInterval` (unref'd) guarded by a `running` re-entrancy flag — a tick firing while a refresh (or boot backfill) is in flight early-returns the in-flight promise. `onClose` (registered at root AFTER the db plugin so it tears down BEFORE pool.end) sets `stopped`, clears the interval, `await inFlight`. Boot backfill awaited in `onReady`; the `!stopped` re-check after it guards the close-during-backfill race. Default-DISABLED (`rtpWorker.enabled` — only the production entrypoint enables it); `safetyMargin > 0` is the only boot invariant ([[decisions#D46]] amendment pt 2, NOT the plan's `margin >= statement_timeout` defect).
- **Single-sourced bucket expression (reconciliation gate).** The UTC-hour-start instant MUST be byte-identical across three sites or the overlay silently double-counts/drops a boundary bucket: the worker's `date_trunc('hour', col AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'` (single-sourced as `hourBucket`), the slice helper's epoch-floor `Math.floor(ms / BUCKET_MS) * BUCKET_MS` (`RTP_BUCKET_SECONDS = 3600`), and the overlay's `bucket >= $start AND bucket < $end`. Provably equal: the epoch is on a UTC hour boundary and UTC has no DST. Sub-hourly (Option F) is a **code-only** fallback (the constant AND the worker `date_trunc` unit change together, never config). The cross-bucket residual (`rounds` non-additive when the same `game_id` is reused across buckets) is the documented `d1_cross_round_exploit` gap, pinned by `s24`/`s24b`, zero in all normal play ([[decisions#D46]] amendment pt 5).
- **Cross-page consistency is per-page, not transactional** — documented behavior, not a bug ([[decisions#D44]] §11).
