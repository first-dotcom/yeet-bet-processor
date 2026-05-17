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
    // BUG-9 CLOSED (phase d 2/3, D47): every remaining non-domain, non-403
    // error is now normalized to the SAME { code, message } envelope as
    // domain errors. `code` is the HTTP status — NOT a new ErrorCode (the
    // domain set stays 100/103/200/201/202/204/205/206); domain vs synthetic
    // is disambiguated by range/context. This closes the BUG-6/BUG-7/BUG-9
    // envelope-inconsistency class enumerated in patterns.md.
    const resolved =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500
    // 5xx / unknown KEEPS the audit-4 M2 scrub: raw pg errors carry constraint
    // and table names, and the post-commit internal-invariant guards throw
    // "internal: …" strings — neither may reach the client. Fastify already
    // logged the real error at error level. Only the envelope SHAPE changed
    // ({statusCode,error,message} → {code,message}); the message stays the
    // generic leak-free constant.
    if (resolved >= 500) {
      reply.code(500).send({ code: 500, message: 'Internal Server Error' })
      return
    }
    // 4xx non-domain: schema-validation 400, invalid-JSON 400 (the original
    // BUG-9 path), invalid-cursor 400, body-limit 413, method-not-allowed
    // 405, … Fastify's own messages on these are client-safe (validation /
    // parse text only — pg internals are 5xx and scrubbed above).
    reply.code(resolved).send({ code: resolved, message: err.message })
  })

  // Route-miss / unknown path / unregistered method → the SAME {code,message}
  // envelope (BUG-9: was Fastify-default {statusCode,error,message}). fp()
  // un-encapsulates so this notFound handler is global, like setErrorHandler.
  fastify.setNotFoundHandler((_req, reply) => {
    reply.code(404).send({ code: 404, message: 'Route not found' })
  })
}

export default fp(errorHandler, { name: 'error-handler' })
