import { afterEach, describe, expect, test } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config.js'

const SNAPSHOT = { ...process.env }

afterEach(() => {
  process.env = { ...SNAPSHOT }
})

function setBaseEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.PORT = '3000'
  process.env.DATABASE_URL = 'postgres://yeet:yeet@localhost:5432/yeet'
  process.env.HMAC_SECRET = 'test'
  process.env.LOG_LEVEL = 'info'
}

describe('config_pool_bounds_cross_check', () => {
  test('pool_min_greater_than_max_throws_config_error', () => {
    setBaseEnv()
    process.env.DATABASE_POOL_MIN = '50'
    process.env.DATABASE_POOL_MAX = '10'
    expect(() => loadConfig()).toThrow(ConfigError)
    expect(() => loadConfig()).toThrow(/DATABASE_POOL_MIN .* must be <= DATABASE_POOL_MAX/)
  })

  test('pool_min_less_or_equal_max_is_ok', () => {
    setBaseEnv()
    process.env.DATABASE_POOL_MIN = '2'
    process.env.DATABASE_POOL_MAX = '20'
    expect(() => loadConfig()).not.toThrow()
  })

  test('pool_min_equal_max_is_ok', () => {
    setBaseEnv()
    process.env.DATABASE_POOL_MIN = '10'
    process.env.DATABASE_POOL_MAX = '10'
    expect(() => loadConfig()).not.toThrow()
  })
})
