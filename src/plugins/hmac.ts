import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { verifyHmac } from '../lib/hmac.js'
import { UnsupportedMediaTypeError } from '../models/errors.js'

export interface HmacPluginOptions {
  secret: string
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer
  }
}

const httpError = (statusCode: number, message: string): Error =>
  Object.assign(new Error(message), { statusCode })

const hmac: FastifyPluginAsync<HmacPluginOptions> = async (fastify, opts) => {
  const { secret } = opts

  // D24: drop ALL default parsers, then register only application/json so any
  // non-JSON content-type hits the wildcard rejector below. This prevents the
  // HMAC verifier (registered only on application/json) from being bypassed by
  // a request that exploits Fastify's default text/plain parser.
  fastify.removeAllContentTypeParsers()

  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, raw, parseDone) => {
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    if (!verifyHmac(req.headers.authorization, body, secret)) {
      return parseDone(httpError(403, 'Forbidden'))
    }
    req.rawBody = body
    if (body.length === 0) return parseDone(null, {})
    try {
      parseDone(null, JSON.parse(body.toString('utf8')))
    } catch {
      parseDone(httpError(400, 'Invalid JSON'))
    }
  })

  // Catch-all: any content-type other than application/json → 415 (code 205).
  // Registered AFTER the exact match so Fastify prefers application/json for
  // JSON requests and only routes non-JSON traffic here. Using
  // UnsupportedMediaTypeError (a DomainError) routes through the consolidated
  // error handler, producing the standard {code,message} envelope (BUG-6 fix).
  fastify.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, _body, parseDone) => {
    parseDone(new UnsupportedMediaTypeError(), undefined)
  })
}

export const hmacPlugin = fp(hmac, { name: 'hmac' })
