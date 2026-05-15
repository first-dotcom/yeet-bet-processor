import type { ActionResult } from './action.js'

export const ErrorCode = Object.freeze({
  INSUFFICIENT_FUNDS: 100,
  ACCOUNT_NOT_FOUND: 103,
  IDEMPOTENCY_CONFLICT: 200,
  // 201 ROLLBACK_OF_ROLLBACK and 202 ORIGINAL_NOT_ROLLBACKABLE are reserved for
  // b5-redux. 203 MIXED_BATCH_TYPES is RETIRED (Q5 Option E permits mixed
  // batches — see decisions.md D38).
  AMOUNT_SUM_OVERFLOW: 204,
  UNSUPPORTED_MEDIA_TYPE: 205,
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

export class InsufficientFundsError extends DomainError {
  readonly rejectedActions: ActionResult[]
  constructor(rejectedActions: ActionResult[]) {
    super(ErrorCode.INSUFFICIENT_FUNDS, 'Player has not enough funds to process an action')
    this.name = 'InsufficientFundsError'
    this.rejectedActions = rejectedActions
  }
}

// D20: within-request duplicate action_id, rejected at the route layer.
export class DuplicateActionIdError extends DomainError {
  constructor() {
    super(ErrorCode.IDEMPOTENCY_CONFLICT, 'Duplicate action_id in request')
    this.name = 'DuplicateActionIdError'
  }
}

// Q4: cross-request payload mismatch on a replayed action_id, OR the
// cross-account 23505/actions_pkey race. Both → HTTP 422 / code 200.
export class IdempotencyConflictError extends DomainError {
  constructor() {
    super(ErrorCode.IDEMPOTENCY_CONFLICT, 'Idempotency conflict on action_id')
    this.name = 'IdempotencyConflictError'
  }
}

// D39: covers BOTH the route-layer per-type sum guard AND the post-success
// resulting-balance range guard (a balance outside [MIN_SAFE, MAX_SAFE] would
// make the BigInt reply serializer throw an uncaught RangeError → 500).
export class AmountSumOverflowError extends DomainError {
  constructor() {
    super(ErrorCode.AMOUNT_SUM_OVERFLOW, 'Sum or resulting balance exceeds MAX_SAFE_INTEGER')
    this.name = 'AmountSumOverflowError'
  }
}

export class UnsupportedMediaTypeError extends DomainError {
  constructor() {
    super(ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'Unsupported Media Type')
    this.name = 'UnsupportedMediaTypeError'
  }
}
