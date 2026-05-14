const MAX = BigInt(Number.MAX_SAFE_INTEGER)
const MIN = BigInt(Number.MIN_SAFE_INTEGER)

export function bigintReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    if (value > MAX || value < MIN) {
      throw new RangeError(`BigInt out of safe integer range: ${value}`)
    }
    return Number(value)
  }
  return value
}

export function stringifyWithBigInt(payload: unknown): string {
  return JSON.stringify(payload, bigintReplacer)
}
