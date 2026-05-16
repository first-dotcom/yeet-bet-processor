import type { FastifyPluginAsync } from 'fastify'
import { type RtpUsersRequest, RtpUsersRequestSchema } from '../schemas/rtp.js'
import { computeRtpUsers } from '../services/rtp.service.js'

// `rtpMaxRangeDays` plumbs in via Fastify plugin options (the hmacPlugin
// `{ secret }` pattern) — db is read off the app-decorated `fastify.db`
// exactly like process.route.ts. No response schema (D44 §6): the bigint
// sums must flow through the app-wide stringifyWithBigInt reply serializer,
// which a response schema would bypass.
export interface RtpUsersRouteOptions {
  rtpMaxRangeDays: number
}

export const rtpUsersRoute: FastifyPluginAsync<RtpUsersRouteOptions> = async (fastify, opts) => {
  fastify.post<{ Body: RtpUsersRequest }>(
    '/reports/rtp/users',
    { schema: { body: RtpUsersRequestSchema } },
    // Service throws InvalidTimeRangeError (→ 400/206) or InvalidCursorError
    // (→ 400 Fastify-default) — the consolidated error handler maps both.
    // Return the result object; the app-level BigInt serializer
    // (setReplySerializer) renders the bigint sums whether the handler
    // returns or reply.send()s — `return` is the thin-handler style, parity
    // with processRoute (service produces the shape, route delegates).
    async (req) => computeRtpUsers(fastify.db, { rtpMaxRangeDays: opts.rtpMaxRangeDays }, req.body),
  )
}
