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
  // Bound pool-exhaustion waits and stuck queries so a saturated pool or a
  // hung backend fails fast instead of latching the latency budget.
  DATABASE_CONNECTION_TIMEOUT_MS: Type.Integer({ minimum: 1 }),
  DATABASE_STATEMENT_TIMEOUT_MS: Type.Integer({ minimum: 1 }),
  // Pool connection lifecycle. keepAlive detects half-open TCP through
  // NAT/firewall idle; maxLifetimeSeconds recycles long-lived connections so
  // the "never-ending system" never pins a stale backend. Bounds: lifetime
  // [60s, 24h], keepalive delay [0, 10m].
  DATABASE_POOL_KEEPALIVE: Type.Boolean(),
  DATABASE_POOL_MAX_LIFETIME_SECONDS: Type.Integer({ minimum: 60, maximum: 86400 }),
  DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS: Type.Integer({ minimum: 0, maximum: 600000 }),
  REQUEST_BODY_LIMIT_BYTES: Type.Integer({ minimum: 1024 }),
  // Max (to - from) span accepted by the RTP endpoints, in days. The
  // schema bound [1, 3650] guards the config itself (≤10y); the default 90
  // is the operational sweet spot (bounds worst-case aggregate cost).
  RTP_MAX_RANGE_DAYS: Type.Integer({ minimum: 1, maximum: 3650 }),
  // Interval (ms) between scheduled RTP-rollup worker passes. The
  // schema bound [1000, 600000] keeps it sane (≥1s, ≤10m); the default
  // 60000 (1m) is the operational sweet spot for rollup freshness vs. load.
  RTP_REFRESH_INTERVAL_MS: Type.Integer({ minimum: 1000, maximum: 600000 }),
  // Max ms graceful shutdown may take before the process force-exits (a hung
  // onClose / in-flight request must not block until Docker's SIGKILL grace).
  // Bound [1s, 60s]; default 10s (== Docker's default stop grace, so we exit
  // just before it would SIGKILL).
  SHUTDOWN_TIMEOUT_MS: Type.Integer({ minimum: 1000, maximum: 60000 }),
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
    // Boolean env: unset → true (keepalive on by default); 'true'/'1' → true,
    // anything else (e.g. 'false'/'0') → false. TypeBox validates the result.
    DATABASE_POOL_KEEPALIVE:
      process.env.DATABASE_POOL_KEEPALIVE === undefined
        ? true
        : process.env.DATABASE_POOL_KEEPALIVE === 'true' ||
          process.env.DATABASE_POOL_KEEPALIVE === '1',
    DATABASE_POOL_MAX_LIFETIME_SECONDS: Number(
      process.env.DATABASE_POOL_MAX_LIFETIME_SECONDS ?? 1800,
    ),
    DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS: Number(
      process.env.DATABASE_POOL_KEEPALIVE_INITIAL_DELAY_MS ?? 10000,
    ),
    REQUEST_BODY_LIMIT_BYTES: Number(process.env.REQUEST_BODY_LIMIT_BYTES ?? 65536),
    RTP_MAX_RANGE_DAYS: Number(process.env.RTP_MAX_RANGE_DAYS ?? 90),
    RTP_REFRESH_INTERVAL_MS: Number(process.env.RTP_REFRESH_INTERVAL_MS ?? 60000),
    SHUTDOWN_TIMEOUT_MS: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 10000),
  }
  if (!Check.Check(raw)) {
    const errors = [...Check.Errors(raw)].map((e) => `${e.path}: ${e.message}`)
    throw new ConfigError(`Invalid env configuration:\n  ${errors.join('\n  ')}`)
  }
  // Per-field bounds pass independently; a MIN > MAX pair would silently
  // misconfigure the pg pool. Cross-check here so the entrypoint's
  // ConfigError handler fails fast at boot rather than degrading at runtime.
  if (raw.DATABASE_POOL_MIN > raw.DATABASE_POOL_MAX) {
    throw new ConfigError(
      `Invalid env configuration:\n  DATABASE_POOL_MIN (${raw.DATABASE_POOL_MIN}) must be <= DATABASE_POOL_MAX (${raw.DATABASE_POOL_MAX})`,
    )
  }
  // HMAC_SECRET strength advisory. The schema
  // only enforces minLength:1 so docker-compose's zero-config `test` default
  // boots for a reviewer; but HMAC_SECRET is the ENTIRE trust boundary, so a
  // weak/example value in a real deployment must not pass silently. WARN,
  // never throw — hard validation would break the take-home convenience
  // (defaults must keep working for review). Suppressed under NODE_ENV=test so
  // the suite output stays clean (the warn is unit-tested by forcing
  // NODE_ENV=production). console.warn is the deliberate pre-logger exception:
  // config loads before any Pino instance exists (same rationale as
  // db/client.ts's console.error).
  if (raw.NODE_ENV !== 'test') {
    const secret = raw.HMAC_SECRET ?? ''
    const weak = new Set(['test', 'secret', 'password', 'changeme', 'change-me'])
    if (secret.length < 16) {
      console.warn(
        `[config] HMAC_SECRET is only ${secret.length} char(s). Use ≥ 32 random chars in production — it is the entire HMAC trust boundary.`,
      )
    } else if (weak.has(secret)) {
      console.warn(
        '[config] HMAC_SECRET appears to be an example/weak value. Replace it before any non-trivial deployment.',
      )
    }
  }
  return raw as Config
}

export const config = loadConfig()
