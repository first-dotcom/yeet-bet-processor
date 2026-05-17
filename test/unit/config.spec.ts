import { afterEach, describe, expect, test, vi } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config.js'

const SNAPSHOT = { ...process.env }

afterEach(() => {
  process.env = { ...SNAPSHOT }
  vi.restoreAllMocks()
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

// phase d 2/3 (pre-audit LOW 5, D47): HMAC_SECRET strength advisory. WARN
// (never throw — docker-compose's `test` default must keep booting for a
// reviewer); suppressed under NODE_ENV=test so the suite output stays clean.
const STRONG = 'x7Q2-aB9fK3mZ1pT8wL5vR0nH6cJ4dG2' // 32 chars, not in the weak set
describe('hmac_secret_strength_advisory', () => {
  test('short_secret_warns_when_not_test_env', () => {
    setBaseEnv()
    process.env.NODE_ENV = 'production'
    process.env.HMAC_SECRET = 'short1' // 6 chars
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadConfig()
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls.flat().join(' ')).toMatch(/HMAC_SECRET is only 6 char/)
  })

  test('short_weak_value_warns_exactly_once_not_double', () => {
    setBaseEnv()
    process.env.NODE_ENV = 'production'
    process.env.HMAC_SECRET = 'test' // 4 chars AND in the weak set
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadConfig()
    // N1: the length gate and the weak-set advisory are mutually exclusive —
    // a short weak value trips ONLY the length warning, never both.
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.flat().join(' ')).toMatch(/HMAC_SECRET is only 4 char/)
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/example\/weak value/)
  })

  test('strong_secret_emits_no_warning', () => {
    setBaseEnv()
    process.env.NODE_ENV = 'production'
    process.env.HMAC_SECRET = STRONG
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadConfig()
    expect(warn).not.toHaveBeenCalled()
  })

  test('test_env_suppresses_the_warning_even_for_a_weak_secret', () => {
    setBaseEnv() // NODE_ENV stays 'test'
    process.env.HMAC_SECRET = 'test'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadConfig()
    expect(warn).not.toHaveBeenCalled()
  })
})
