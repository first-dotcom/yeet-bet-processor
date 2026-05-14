import { createHmac } from 'node:crypto'

export function signRequestBody(bodyString: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(Buffer.from(bodyString, 'utf8')).digest('hex')
  return `HMAC-SHA256 ${digest}`
}

export function signedRequest(
  body: object | string,
  secret: string,
): { rawBody: string; authHeader: string } {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body)
  return { rawBody, authHeader: signRequestBody(rawBody, secret) }
}
