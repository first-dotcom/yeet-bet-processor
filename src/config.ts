import 'dotenv/config'
import { type Static, Type } from '@sinclair/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'

const EnvSchema = Type.Object({
  NODE_ENV: Type.Union([
    Type.Literal('development'),
    Type.Literal('production'),
    Type.Literal('test'),
  ]),
  PORT: Type.Integer({ minimum: 1, maximum: 65535 }),
  DATABASE_URL: Type.String({ minLength: 1 }),
  HMAC_SECRET: Type.String({ minLength: 1 }),
  LOG_LEVEL: Type.Union([
    Type.Literal('fatal'),
    Type.Literal('error'),
    Type.Literal('warn'),
    Type.Literal('info'),
    Type.Literal('debug'),
    Type.Literal('trace'),
  ]),
  DATABASE_POOL_MAX: Type.Integer({ minimum: 1, maximum: 200 }),
  DATABASE_POOL_MIN: Type.Integer({ minimum: 0 }),
  // audit-1 FIX 3: bound pool-exhaustion waits and stuck queries (D19).
  DATABASE_CONNECTION_TIMEOUT_MS: Type.Integer({ minimum: 1 }),
  DATABASE_STATEMENT_TIMEOUT_MS: Type.Integer({ minimum: 1 }),
  REQUEST_BODY_LIMIT_BYTES: Type.Integer({ minimum: 1024 }),
  // D44: max (to - from) span accepted by the RTP endpoints, in days. The
  // schema bound [1, 3650] guards the config itself (≤10y); the default 90
  // is the operational sweet spot (bounds worst-case aggregate cost).
  RTP_MAX_RANGE_DAYS: Type.Integer({ minimum: 1, maximum: 3650 }),
  // D46: interval (ms) between scheduled RTP-rollup worker passes. The
  // schema bound [1000, 600000] keeps it sane (≥1s, ≤10m); the default
  // 60000 (1m) is the operational sweet spot for rollup freshness vs. load.
  RTP_REFRESH_INTERVAL_MS: Type.Integer({ minimum: 1000, maximum: 600000 }),
})

export type Config = Static<typeof EnvSchema>
const Check = TypeCompiler.Compile(EnvSchema)

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export function loadConfig(): Config {
  const raw = {
    NODE_ENV: process.env.NODE_ENV,
    PORT: process.env.PORT ? Number(process.env.PORT) : undefined,
    DATABASE_URL: process.env.DATABASE_URL,
    HMAC_SECRET: process.env.HMAC_SECRET,
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
    DATABASE_POOL_MAX: Number(process.env.DATABASE_POOL_MAX ?? 20),
    DATABASE_POOL_MIN: Number(process.env.DATABASE_POOL_MIN ?? 2),
    DATABASE_CONNECTION_TIMEOUT_MS: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS ?? 5000),
    DATABASE_STATEMENT_TIMEOUT_MS: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS ?? 5000),
    REQUEST_BODY_LIMIT_BYTES: Number(process.env.REQUEST_BODY_LIMIT_BYTES ?? 65536),
    RTP_MAX_RANGE_DAYS: Number(process.env.RTP_MAX_RANGE_DAYS ?? 90),
    RTP_REFRESH_INTERVAL_MS: Number(process.env.RTP_REFRESH_INTERVAL_MS ?? 60000),
  }
  if (!Check.Check(raw)) {
    const errors = [...Check.Errors(raw)].map((e) => `${e.path}: ${e.message}`)
    throw new ConfigError(`Invalid env configuration:\n  ${errors.join('\n  ')}`)
  }
  // audit-4 L5: per-field bounds pass independently; a MIN > MAX pair would
  // silently misconfigure the pg pool. Cross-check here so the entrypoint's
  // ConfigError handler fails fast at boot rather than degrading at runtime.
  if (raw.DATABASE_POOL_MIN > raw.DATABASE_POOL_MAX) {
    throw new ConfigError(
      `Invalid env configuration:\n  DATABASE_POOL_MIN (${raw.DATABASE_POOL_MIN}) must be <= DATABASE_POOL_MAX (${raw.DATABASE_POOL_MAX})`,
    )
  }
  return raw as Config
}

export const config = loadConfig()
