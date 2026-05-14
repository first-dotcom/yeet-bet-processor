import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { hmacPlugin } from './plugins/hmac.js'
import { healthRoute } from './routes/health.route.js'
import { processRoute } from './routes/process.route.js'

const AUTH_HEADER_REDACT_PATH = 'req.headers.authorization'

export interface BuildAppOptions {
  secret: string
  logger?: FastifyServerOptions['logger']
  bodyLimit?: number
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
  })
  await app.register(hmacPlugin, { secret: opts.secret })
  await app.register(healthRoute)
  await app.register(processRoute)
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
      logger: { level: config.LOG_LEVEL },
      bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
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
