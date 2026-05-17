// phase d 3/3 (audit-4 N5) — unit tests for the shutdown/fatal primitives.
// The production wiring (process.on(...) inside `if (isEntrypoint())`) never
// runs under vitest, so server.ts exports gracefulShutdown/handleFatal with
// injected close/exit/log specifically so the timeout race + fatal path are
// testable WITHOUT booting Fastify or actually killing the test process.
import { describe, expect, test, vi } from 'vitest'
import { gracefulShutdown, handleFatal } from '../../src/server.js'

const mkLog = () => ({ info: vi.fn(), error: vi.fn(), fatal: vi.fn() })
const tick = () => new Promise((r) => setImmediate(r))

describe('gracefulShutdown', () => {
  test('close resolves in time → exit(0), logs completion, no error', async () => {
    const log = mkLog()
    const exit = vi.fn()
    await gracefulShutdown('SIGTERM', {
      close: () => Promise.resolve(),
      exit,
      log,
      timeoutMs: 1000,
    })
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
    expect(log.info).toHaveBeenCalledWith({ signal: 'SIGTERM' }, 'shutdown complete')
    expect(log.error).not.toHaveBeenCalled()
  })

  test('close hangs past timeoutMs → exit(1), logs timeout', async () => {
    const log = mkLog()
    const exit = vi.fn()
    await gracefulShutdown('SIGTERM', {
      close: () => new Promise<void>(() => {}), // never resolves
      exit,
      log,
      timeoutMs: 30,
    })
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
    expect(log.error).toHaveBeenCalledWith(
      { signal: 'SIGTERM', timeoutMs: 30 },
      'shutdown timed out — forcing exit',
    )
  })

  test('close rejects → exit(1), logs failure (not a timeout)', async () => {
    const log = mkLog()
    const exit = vi.fn()
    await gracefulShutdown('SIGINT', {
      close: () => Promise.reject(new Error('onClose blew up')),
      exit,
      log,
      timeoutMs: 1000,
    })
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
    expect(log.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'shutdown failed — forcing exit',
    )
  })
})

describe('handleFatal', () => {
  test('logs fatal and triggers the shutdown; does not exit when shutdown succeeds', async () => {
    const log = mkLog()
    const exit = vi.fn()
    const runShutdown = vi.fn().mockResolvedValue(undefined)
    handleFatal('uncaughtException', { err: new Error('boom') }, log, runShutdown, exit)
    expect(log.fatal).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'uncaughtException — terminating',
    )
    expect(runShutdown).toHaveBeenCalledTimes(1)
    expect(runShutdown).toHaveBeenCalledWith('uncaughtException')
    await tick()
    expect(exit).not.toHaveBeenCalled() // gracefulShutdown owns the exit code
  })

  test('force-exits(1) when the shutdown attempt itself rejects', async () => {
    const log = mkLog()
    const exit = vi.fn()
    const runShutdown = vi.fn().mockRejectedValue(new Error('shutdown also failed'))
    handleFatal('unhandledRejection', { reason: 'x' }, log, runShutdown, exit)
    await tick()
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })
})
