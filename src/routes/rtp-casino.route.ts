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
    // calendar guard. Return the object directly so the reply serializer
    // renders the bigint sums (never reply.send a bigint payload).
    async (req) =>
      computeRtpCasino(fastify.db, { rtpMaxRangeDays: opts.rtpMaxRangeDays }, req.body),
  )
}
