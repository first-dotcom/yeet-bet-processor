import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { DomainError, ErrorCode } from '../models/errors.js'

// D38: 203 MIXED_BATCH_TYPES retired; 201/202 reserved for b5-redux. The
// exhaustive `never` guard compile-forces a mapping for any new ErrorCode.
function httpStatusForCode(code: ErrorCode): number {
  switch (code) {
    case ErrorCode.INSUFFICIENT_FUNDS:
    case ErrorCode.AMOUNT_SUM_OVERFLOW:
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
    reply.send(err)
  })
}

export default fp(errorHandler, { name: 'error-handler' })
