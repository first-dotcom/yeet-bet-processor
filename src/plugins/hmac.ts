import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { verifyHmac } from '../lib/hmac.js'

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

  fastify.removeContentTypeParser('application/json')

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

  fastify.setErrorHandler((err, _req, reply) => {
    const code = (err as { statusCode?: number }).statusCode ?? reply.statusCode
    if (code === 403) {
      reply.code(403).type('text/plain').send('')
      return
    }
    reply.send(err)
  })
}

export const hmacPlugin = fp(hmac, { name: 'hmac' })
