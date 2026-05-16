import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { DomainError, ErrorCode } from '../models/errors.js'

function httpStatusForCode(code: ErrorCode): number {
  switch (code) {
    case ErrorCode.INSUFFICIENT_FUNDS:
    case ErrorCode.AMOUNT_SUM_OVERFLOW:
    case ErrorCode.INVALID_TIME_RANGE:
      return 400
    case ErrorCode.ACCOUNT_NOT_FOUND:
      return 404
    case ErrorCode.IDEMPOTENCY_CONFLICT:
    case ErrorCode.ROLLBACK_OF_ROLLBACK:
    case ErrorCode.ORIGINAL_NOT_ROLLBACKABLE:
      return 422
    case ErrorCode.UNSUPPORTED_MEDIA_TYPE:
      return 415
    default: {
      const _exhaustive: never = code
      throw new Error(`Unmapped error code: ${String(_exhaustive)}`)
    }
  }
}

const errorHandler: FastifyPluginAsync = async (fastify) => {
  fastify.setErrorHandler((err, _req, reply) => {
    const statusCode = (err as { statusCode?: number }).statusCode ?? reply.statusCode
    if (statusCode === 403) {
      reply.code(403).type('text/plain').send('')
      return
    }
    if (err instanceof DomainError) {
      const domain = err as DomainError
      reply
        .code(httpStatusForCode(domain.code))
        .send({ code: domain.code, message: domain.message })
      return
    }
    // Non-DomainError, non-403. A 4xx (schema-validation 400, invalid-JSON
    // 400 per BUG-9, body-limit 413) keeps the informative Fastify-default
    // envelope — accepted today, normalized in phase d (BUG-9-class; see
    // patterns.md "Structured-envelope discipline"). A 5xx / unknown error
    // MUST NOT echo err.message to the client: raw pg errors carry constraint
    // and table names, and the post-commit internal-invariant guards throw
    // "internal: …" strings. Fastify has already logged the real error at
    // error level for ops; the client gets a generic, leak-free body.
    const resolved =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500
    if (resolved >= 500) {
      reply.code(resolved).send({
        statusCode: resolved,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
      return
    }
    reply.send(err)
  })
}

export default fp(errorHandler, { name: 'error-handler' })
