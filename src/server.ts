import Fastify from 'fastify'
import { config } from './config.js'

const app = Fastify({
  logger: {
    level: config.LOG_LEVEL,
    redact: ['req.headers.authorization'],
  },
  bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
})

app.get('/health', async () => ({ status: 'ok' }))

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down')
  await app.close()
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

try {
  await app.listen({ host: '0.0.0.0', port: config.PORT })
} catch (err) {
  app.log.error(err)
  process.exit(1)
}
