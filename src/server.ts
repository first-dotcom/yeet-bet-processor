import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { stringifyWithBigInt } from './lib/bigint-json.js'
import dbPlugin from './plugins/db.js'
import errorHandlerPlugin from './plugins/error-handler.js'
import { hmacPlugin } from './plugins/hmac.js'
import { healthRoute } from './routes/health.route.js'
import { processRoute } from './routes/process.route.js'
import { readyRoute } from './routes/ready.route.js'
import { rtpCasinoRoute } from './routes/rtp-casino.route.js'
import { rtpUsersRoute } from './routes/rtp-users.route.js'
import { DEFAULT_SAFETY_MARGIN_MS, refreshRtpRollup } from './services/rtp-refresh.service.js'

const AUTH_HEADER_REDACT_PATH = 'req.headers.authorization'

export interface BuildAppDbOptions {
  databaseUrl: string
  poolMax?: number
  poolMin?: number
  poolConnectionTimeoutMs?: number
  poolStatementTimeoutMs?: number
  poolKeepAlive?: boolean
  poolKeepAliveInitialDelayMs?: number
  poolMaxLifetimeSeconds?: number
}

// D46-4: RTP scheduled-rollup worker wiring. DISABLED by default — the
// 431-test suite + every integration test calls buildApp WITHOUT this option,
// so `rtp_refresh_state.backfilled` stays false ⇒ the read path stays on the
// raw fallback ⇒ identical behavior ⇒ the suite stays green. Only the
// production entrypoint passes `{ enabled: true }`.
export interface BuildAppRtpWorkerOptions {
  enabled?: boolean
  refreshIntervalMs?: number
  safetyMarginMs?: number
}

export interface BuildAppOptions {
  secret: string
  db?: BuildAppDbOptions
  logger?: FastifyServerOptions['logger']
  bodyLimit?: number
  // D44: RTP max (to-from) window in days. Optional + defaulted (90) here so
  // every existing buildApp caller/test stays unchanged; the entrypoint
  // threads the validated config value.
  rtpMaxRangeDays?: number
  // D46-4: scheduled RTP-rollup worker. Default DISABLED (see above).
  rtpWorker?: BuildAppRtpWorkerOptions
}

function withAuthRedact(
  loggerOpt: FastifyServerOptions['logger'],
): NonNullable<FastifyServerOptions['logger']> {
  if (loggerOpt === undefined || loggerOpt === false) return false
  if (loggerOpt === true) return { redact: [AUTH_HEADER_REDACT_PATH] }
  // Already-constructed Pino instance — cannot merge options into it
  if (typeof loggerOpt === 'object' && 'child' in loggerOpt) return loggerOpt
  const existing = Array.isArray(loggerOpt.redact) ? loggerOpt.redact : []
  return {
    ...loggerOpt,
    redact: [...existing, AUTH_HEADER_REDACT_PATH],
  }
}

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: withAuthRedact(opts.logger),
    ...(opts.bodyLimit !== undefined ? { bodyLimit: opts.bodyLimit } : {}),
    ajv: {
      customOptions: {
        // All four are fail-loud: unknown fields, defaults, and type
        // coercion never silently mutate a request. `useDefaults:false`
        // keeps parity with `coerceTypes:false`/`removeAdditional:false`
        // (audit-4 L3) — no schema declares a `default`, so this is inert
        // today and guards against a future `default` masking a missing
        // required field.
        removeAdditional: false,
        useDefaults: false,
        coerceTypes: false,
        allErrors: false,
      },
    },
  })
  app.setReplySerializer((payload) => stringifyWithBigInt(payload))
  if (opts.db) {
    await app.register(dbPlugin, {
      databaseUrl: opts.db.databaseUrl,
      ...(opts.db.poolMax !== undefined ? { poolMax: opts.db.poolMax } : {}),
      ...(opts.db.poolMin !== undefined ? { poolMin: opts.db.poolMin } : {}),
      ...(opts.db.poolConnectionTimeoutMs !== undefined
        ? { poolConnectionTimeoutMs: opts.db.poolConnectionTimeoutMs }
        : {}),
      ...(opts.db.poolStatementTimeoutMs !== undefined
        ? { poolStatementTimeoutMs: opts.db.poolStatementTimeoutMs }
        : {}),
      ...(opts.db.poolKeepAlive !== undefined ? { poolKeepAlive: opts.db.poolKeepAlive } : {}),
      ...(opts.db.poolKeepAliveInitialDelayMs !== undefined
        ? { poolKeepAliveInitialDelayMs: opts.db.poolKeepAliveInitialDelayMs }
        : {}),
      ...(opts.db.poolMaxLifetimeSeconds !== undefined
        ? { poolMaxLifetimeSeconds: opts.db.poolMaxLifetimeSeconds }
        : {}),
    })
  }
  await app.register(hmacPlugin, { secret: opts.secret })
  await app.register(errorHandlerPlugin)
  await app.register(healthRoute)
  await app.register(readyRoute)
  await app.register(processRoute)
  await app.register(rtpUsersRoute, { rtpMaxRangeDays: opts.rtpMaxRangeDays ?? 90 })
  await app.register(rtpCasinoRoute, { rtpMaxRangeDays: opts.rtpMaxRangeDays ?? 90 })

  // ── D46-4: RTP scheduled-rollup worker (default DISABLED) ────────────────
  if (opts.rtpWorker?.enabled === true) {
    if (opts.db === undefined) {
      // The worker needs fastify.db; refuse to enable it without a db (the
      // entrypoint always passes db, so this only guards a misconfigured
      // caller). Fail loud, ConfigError-style.
      throw new Error('rtp worker enabled but no db configured')
    }
    const safetyMarginMs = opts.rtpWorker.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS
    // USER DECISION (controller-confirmed, overrides the original plan's
    // `margin >= statement_timeout` check — that check makes the documented
    // default config un-bootable): the cutoff formula inside the worker
    // already subtracts BOTH statementTimeoutMs and safetyMarginMs (lag ≈
    // stmt+margin), which closes the uuid-PK commit-skew per D46 §1. The only
    // boot invariant we assert here is a strictly-positive margin. Fail loud.
    if (safetyMarginMs <= 0) {
      throw new Error('rtp worker safetyMarginMs must be > 0')
    }
    // Thread the pooled statement_timeout through so the worker's cutoff lag
    // matches makeDb's statement_timeout (same number both places). Undefined
    // ⇒ the worker's own 5000ms default, identical to makeDb's default — kept
    // in sync deliberately. CONSEQUENCE (D46 §1): the pool's statement_timeout
    // and the worker's commit-skew safety lag are COUPLED — lowering the pool
    // statement_timeout also shortens the worker's cutoff lag (cutoff = now −
    // statement_timeout − safetyMargin), so a too-low statement_timeout can
    // narrow the commit-visibility safety margin below what D46 §1 requires.
    const statementTimeoutMs = opts.db.poolStatementTimeoutMs
    const refreshIntervalMs = opts.rtpWorker.refreshIntervalMs ?? 60_000
    const tickOpts = {
      safetyMarginMs,
      ...(statementTimeoutMs !== undefined ? { statementTimeoutMs } : {}),
    }

    let timer: NodeJS.Timeout | undefined
    // Tracks THE single truly-in-flight refresh (boot backfill OR an interval
    // tick) so the onClose teardown can await exactly it before the db pool
    // closes (avoids a "query on a closed pool" race + an open-handle leak).
    // The `running` re-entrancy guard below enforces that at most ONE refresh
    // is ever in flight, so this is always a reference to the one that is
    // actually running (never a newer tick that shadowed an older still-running
    // one). Always a settled-or-pending promise; never rejects (each runner
    // catches itself).
    let inFlight: Promise<unknown> = Promise.resolve()
    let stopped = false
    // Same-process concurrency guard. timer.unref() + a refresh slower than
    // refreshIntervalMs would otherwise overlap ticks: tick B would reassign
    // inFlight, leaving tick A untracked, and onClose could await B (fast
    // advisory-lock skip) then pool.end() while A is still mid-transaction
    // (use-after-pool-end). `running` makes overlapping ticks early-return the
    // already-in-flight promise, so only one refresh runs at a time and
    // inFlight always references it. The boot backfill also sets `running` so a
    // tick can't run concurrently with it. NOTE: this guards a SINGLE process;
    // the worker's pg advisory xact-lock remains the multi-instance defense.
    let running = false

    // A scheduled tick must NEVER crash the server ("the system is
    // never-ending"). Catch + log at error level and carry on; the read path
    // safely serves raw/overlay regardless of a stale rollup.
    const runTick = (): Promise<unknown> => {
      // Already a refresh (tick or boot backfill) in flight — skip this tick
      // and hand back the in-flight promise so callers/onClose still await
      // the one true refresh.
      if (running) return inFlight
      running = true
      // .catch BEFORE .finally keeps `p` (and thus inFlight) non-rejecting so
      // the onClose `await inFlight` can never throw.
      const p = refreshRtpRollup(app.db, tickOpts)
        .catch((err: unknown) => {
          app.log.error({ err }, 'rtp refresh failed')
        })
        .finally(() => {
          running = false
        })
      inFlight = p
      return p
    }

    // Boot the worker once the app is ready (fastify.db decorated, pool
    // verified via the db plugin's SELECT 1). onReady runs during
    // app.ready()/listen(), so the one-time backfill is awaited before the
    // server begins serving — the rollup is ready first (plan intent).
    app.addHook('onReady', async () => {
      // The migration seeds the singleton rtp_refresh_state(id=1); the worker
      // upserts it defensively — no extra upsert needed here.
      // Hold the same-process `running` guard across the WHOLE boot backfill so
      // an interval tick (none is armed yet, but be defensive) can never run
      // concurrently with it; cleared in the finally below.
      running = true
      const bootBackfill = (async () => {
        try {
          // backfilled=false ⇒ run the one-time chunked backfill (the worker
          // chunks internally and SETS backfilled=true on success). Already
          // backfilled ⇒ skip the costly backfill; the interval handles
          // incremental refresh from here on.
          // follow-up (D46-7): isBackfilled() belongs on rtp-refresh.service —
          // this raw SELECT duplicates state knowledge the frozen worker owns;
          // hoist it once the service is unfrozen (Issue #3, intentionally
          // deferred this task — the worker service is frozen).
          const stateRows = (await app.db.execute(
            sql`SELECT backfilled FROM rtp_refresh_state WHERE id = 1`,
          )) as { rows: { backfilled: boolean }[] }
          const alreadyBackfilled = stateRows.rows[0]?.backfilled === true
          if (!alreadyBackfilled) {
            await refreshRtpRollup(app.db, { ...tickOpts, backfill: true })
            // D46-7: refresh planner stats right after the one-shot bulk
            // backfill. Autovacuum has not yet ANALYZEd the freshly bulk-
            // loaded rollup tables, so the planner would otherwise use
            // stale/empty stats for the overlay's interior scan (EXPLAIN-
            // confirmed worst-case penalty at scale; risks worse plan
            // regressions as the rollup grows). Worker-owned, small tables;
            // ANALYZE is fast + safe (ShareUpdateExclusiveLock, no read
            // block). In the try ⇒ a failure here is logged + tolerated
            // (stale stats are degraded-but-correct, never a crash).
            await app.db.execute(sql`ANALYZE rtp_user_bucket`)
            await app.db.execute(sql`ANALYZE rtp_casino_bucket`)
          }
        } catch (err) {
          // Degraded-but-correct beats down: if the boot backfill throws, log
          // and CONTINUE (do NOT crash). The read path falls back to raw
          // while backfilled=false.
          app.log.error({ err }, 'rtp boot backfill failed')
        } finally {
          running = false
        }
      })()
      inFlight = bootBackfill
      await bootBackfill
      // Start the scheduled incremental refresh. unref() so a pending timer
      // never keeps the process alive past shutdown. The `!stopped` re-check
      // guards the close-during-backfill race: if app.close() ran while the
      // (awaited) boot backfill was in flight, onClose set stopped=true +
      // awaited the backfill; control resumes here, sees stopped, and skips
      // arming the interval (otherwise a live timer would leak past close).
      if (!stopped) {
        timer = setInterval(() => {
          void runTick()
        }, refreshIntervalMs)
        timer.unref()
      }
    })

    // Teardown. Registered at the ROOT context AFTER app.register(dbPlugin),
    // so by avvio's LIFO close queue (boot.js: _closeQ.unshift) this hook runs
    // BEFORE the db plugin's onClose pool.end() — the scheduler is torn down
    // (interval cleared, in-flight refresh awaited to settle) while the pool
    // is still open.
    app.addHook('onClose', async () => {
      stopped = true
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      // inFlight never rejects (runTick swallows); awaiting it lets any tick
      // mid-transaction finish on the still-open pool.
      await inFlight
    })
  }

  return app
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

// ── Shutdown + fatal-handler primitives (phase d 3/3, audit-4 N5) ──────────
// Exported so they are unit-testable: the `if (isEntrypoint())` block below
// never runs under vitest (isEntrypoint() is false), so the production wiring
// itself can't be exercised — but these can, with injected close/exit/log.

interface ShutdownLog {
  info(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}
interface FatalLog extends ShutdownLog {
  fatal(obj: object, msg?: string): void
}

export interface GracefulShutdownDeps {
  // Resolves once the server has fully closed (Fastify app.close()).
  close: () => Promise<void>
  // Process exit, injected so tests assert the code without killing vitest.
  exit: (code: number) => void
  log: ShutdownLog
  // Hard cap (ms): if close() outlives this, force-exit(1) instead of letting
  // Docker SIGKILL at its stop-grace deadline.
  timeoutMs: number
}

// Race app.close() against timeoutMs. close-wins → exit(0); timeout or a
// close() rejection → log + exit(1). The timeout uses a RESOLVING sentinel
// (never a rejecting promise) and the timer is always cleared, so a late
// timer can never become an unhandled rejection after close() already won.
export async function gracefulShutdown(signal: string, deps: GracefulShutdownDeps): Promise<void> {
  deps.log.info({ signal }, 'shutdown initiated')
  const TIMED_OUT = Symbol('timed_out')
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutP = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), deps.timeoutMs)
  })
  try {
    const outcome = await Promise.race([deps.close().then(() => 'closed' as const), timeoutP])
    if (timer !== undefined) clearTimeout(timer)
    if (outcome === TIMED_OUT) {
      deps.log.error({ signal, timeoutMs: deps.timeoutMs }, 'shutdown timed out — forcing exit')
      deps.exit(1)
      return
    }
    deps.log.info({ signal }, 'shutdown complete')
    deps.exit(0)
  } catch (err) {
    if (timer !== undefined) clearTimeout(timer)
    deps.log.error({ err }, 'shutdown failed — forcing exit')
    deps.exit(1)
  }
}

// uncaughtException / unhandledRejection are NOT swallowed: log.fatal, then
// attempt the same graceful shutdown; if that itself fails, hard exit(1). The
// "never-ending system" guarantee is delivered by docker-compose
// `restart: unless-stopped`, NOT by pretending the fault did not happen.
export function handleFatal(
  label: string,
  payload: object,
  log: FatalLog,
  runShutdown: (signal: string) => Promise<void>,
  exit: (code: number) => void,
): void {
  log.fatal(payload, `${label} — terminating`)
  runShutdown(label).catch(() => exit(1))
}

if (isEntrypoint()) {
  // Entrypoint is the only place outside Pino allowed to write to stderr —
  // ConfigError fires during module load, before any logger exists.
  try {
    const { config } = await import('./config.js')
    const app = await buildApp({
      secret: config.HMAC_SECRET,
      db: {
        databaseUrl: config.DATABASE_URL,
        poolMax: config.DATABASE_POOL_MAX,
        poolMin: config.DATABASE_POOL_MIN,
        poolConnectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
        poolStatementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
        poolKeepAlive: config.DATABASE_POOL_KEEPALIVE,
        poolKeepAliveInitialDelayMs: config.DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS,
        poolMaxLifetimeSeconds: config.DATABASE_POOL_MAX_LIFETIME_SECONDS,
      },
      logger: { level: config.LOG_LEVEL },
      bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
      rtpMaxRangeDays: config.RTP_MAX_RANGE_DAYS,
      // D46-4: production runs the scheduled rollup worker. The boot backfill
      // is awaited inside buildApp's onReady (fired by app.listen() below), so
      // the rollup is ready before serving; if it errors it logs + continues
      // (the read path falls back to raw while backfilled=false — degraded but
      // correct). statementTimeoutMs is threaded via db.poolStatementTimeoutMs
      // above; safetyMarginMs defaults to DEFAULT_SAFETY_MARGIN_MS.
      rtpWorker: { enabled: true, refreshIntervalMs: config.RTP_REFRESH_INTERVAL_MS },
    })

    // audit N2: single-shot guard. A second signal/fatal arriving while a
    // shutdown is already in flight must be a no-op — not a second
    // gracefulShutdown (which would arm a second timer, call app.close()
    // again, and race a second process.exit). onSignal flips `terminating`
    // synchronously before gracefulShutdown runs, so any later signal/fatal
    // short-circuits. gracefulShutdown/handleFatal themselves are unchanged.
    let terminating = false
    const onSignal = (signal: string): Promise<void> => {
      if (terminating) return Promise.resolve()
      terminating = true
      return gracefulShutdown(signal, {
        close: () => app.close(),
        exit: (code) => process.exit(code),
        log: app.log,
        timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      })
    }
    process.on('SIGTERM', () => {
      void onSignal('SIGTERM')
    })
    process.on('SIGINT', () => {
      void onSignal('SIGINT')
    })
    // Last-resort fail-safes: a stray throw/rejection must log + cleanly tear
    // down (docker-compose then restarts), never silently wedge the process.
    // The `terminating` short-circuit also suppresses a duplicate log.fatal +
    // force-exit when a fatal fires during an in-flight shutdown (onSignal's
    // own guard already makes the inner runShutdown a no-op).
    process.on('uncaughtException', (err) => {
      if (terminating) return
      handleFatal('uncaughtException', { err }, app.log, onSignal, (code) => process.exit(code))
    })
    process.on('unhandledRejection', (reason) => {
      if (terminating) return
      handleFatal('unhandledRejection', { reason }, app.log, onSignal, (code) => process.exit(code))
    })

    try {
      await app.listen({ host: '0.0.0.0', port: config.PORT })
    } catch (err) {
      app.log.error(err)
      process.exit(1)
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'ConfigError') {
      process.stderr.write(`${err.message}\n`)
      process.exit(1)
    }
    throw err
  }
}
