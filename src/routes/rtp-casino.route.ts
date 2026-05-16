import type { FastifyPluginAsync } from 'fastify'
import { type RtpCasinoRequest, RtpCasinoRequestSchema } from '../schemas/rtp.js'
import { computeRtpCasino } from '../services/rtp.service.js'

// Mirrors rtp-users.route.ts: plain FastifyPluginAsync, db off the
// app-decorated `fastify.db`, rtpMaxRangeDays via plugin options. Casino has
// no cursor/limit/user_ids — one row per currency, envelope parity only.
export interface RtpCasinoRouteOptions {
  rtpMaxRangeDays: number
}

export const rtpCasinoRoute: FastifyPluginAsync<RtpCasinoRouteOptions> = async (fastify, opts) => {
  fastify.post<{ Body: RtpCasinoRequest }>(
    '/reports/rtp/casino',
    { schema: { body: RtpCasinoRequestSchema } },
    // Service throws InvalidTimeRangeError (→ 400/206) — incl. the strict
    // calendar guard. Return the result object; the app-level BigInt
    // serializer (setReplySerializer) renders the bigint sums whether the
    // handler returns or reply.send()s — `return` is the thin-handler style,
    // parity with processRoute (service produces the shape, route delegates).
    async (req) =>
      computeRtpCasino(fastify.db, { rtpMaxRangeDays: opts.rtpMaxRangeDays }, req.body),
  )
}
