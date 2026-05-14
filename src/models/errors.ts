export const ErrorCode = Object.freeze({
  INSUFFICIENT_FUNDS: 100,
  ACCOUNT_NOT_FOUND: 103,
  IDEMPOTENCY_CONFLICT: 200,
  ROLLBACK_OF_ROLLBACK: 201,
  ORIGINAL_NOT_ROLLBACKABLE: 202,
} as const)
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]

export class DomainError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'DomainError'
  }
}

export class AccountNotFoundError extends DomainError {
  constructor() {
    super(ErrorCode.ACCOUNT_NOT_FOUND, 'Account not found')
    this.name = 'AccountNotFoundError'
  }
}
