import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { stringifyWithBigInt } from './lib/bigint-json.js'
import dbPlugin from './plugins/db.js'
import errorHandlerPlugin from './plugins/error-handler.js'
import { hmacPlugin } from './plugins/hmac.js'
import { healthRoute } from './routes/health.route.js'
import { processRoute } from './routes/process.route.js'
import { rtpCasinoRoute } from './routes/rtp-casino.route.js'
import { rtpUsersRoute } from './routes/rtp-users.route.js'

const AUTH_HEADER_REDACT_PATH = 'req.headers.authorization'

export interface BuildAppDbOptions {
  databaseUrl: string
  poolMax?: number
  poolMin?: number
  poolConnectionTimeoutMs?: number
  poolStatementTimeoutMs?: number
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
    })
  }
  await app.register(hmacPlugin, { secret: opts.secret })
  await app.register(errorHandlerPlugin)
  await app.register(healthRoute)
  await app.register(processRoute)
  await app.register(rtpUsersRoute, { rtpMaxRangeDays: opts.rtpMaxRangeDays ?? 90 })
  await app.register(rtpCasinoRoute, { rtpMaxRangeDays: opts.rtpMaxRangeDays ?? 90 })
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
      },
      logger: { level: config.LOG_LEVEL },
      bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
      rtpMaxRangeDays: config.RTP_MAX_RANGE_DAYS,
    })

    const shutdown = async (signal: string) => {
      app.log.info({ signal }, 'shutting down')
      await app.close()
      process.exit(0)
    }
    process.on('SIGTERM', () => shutdown('SIGTERM'))
    process.on('SIGINT', () => shutdown('SIGINT'))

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
