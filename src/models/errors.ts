import type { ActionResult } from './action.js'

export const ErrorCode = Object.freeze({
  INSUFFICIENT_FUNDS: 100,
  ACCOUNT_NOT_FOUND: 103,
  IDEMPOTENCY_CONFLICT: 200,
  // b5-redux (D40): rollback-of-rollback and original-not-rollbackable.
  ROLLBACK_OF_ROLLBACK: 201,
  ORIGINAL_NOT_ROLLBACKABLE: 202,
  // 203 MIXED_BATCH_TYPES is RETIRED (Q5 Option E permits mixed batches — D38).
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

// b5-redux (D25/D40): the rollback target is itself a rollback row. Terminal —
// "no undo the undo" (D29).
export class RollbackOfRollbackError extends DomainError {
  constructor() {
    super(ErrorCode.ROLLBACK_OF_ROLLBACK, 'Cannot roll back a rollback action')
    this.name = 'RollbackOfRollbackError'
  }
}

// b5-redux (D25/D26/D40): single GENERIC message for ALL 202 sub-cases
// (rejected / rolled_back / pre_rollback_pending / noop_matched target +
// cross-scope). No state-enumeration oracle across accounts.
export class OriginalNotRollbackableError extends DomainError {
  constructor() {
    super(ErrorCode.ORIGINAL_NOT_ROLLBACKABLE, 'Original action is not in a rollback-able state')
    this.name = 'OriginalNotRollbackableError'
  }
}
