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
  // D44: RTP from/to invalid (from≥to, range > RTP_MAX_RANGE_DAYS, or an
  // unparseable/impossible date). Single code for all time-value sub-cases.
  INVALID_TIME_RANGE: 206,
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

// D44 sub-decision 5/12: a single error class for ALL RTP time-value failures
// (unparseable/impossible date, from≥to, range > RTP_MAX_RANGE_DAYS). Thrown
// at the route layer (parity with DuplicateActionIdError /
// AmountSumOverflowError). One generic message — no sub-case oracle
// (D5/D35 discipline). httpStatusForCode maps 206 → HTTP 400.
export class InvalidTimeRangeError extends DomainError {
  constructor() {
    super(ErrorCode.INVALID_TIME_RANGE, 'Invalid time range')
    this.name = 'InvalidTimeRangeError'
  }
}

// D44 sub-decision 2 / DELIVERABLE 4: a malformed/tampered RTP pagination
// cursor is a client INPUT error, not a time-range domain error and not a
// {code,message} domain failure. Deliberately a plain Error carrying
// statusCode:400 so the consolidated error handler's non-DomainError,
// non-403, <500 branch emits the Fastify-default 400 envelope — parity with
// the schema-validation 400 / invalid-JSON 400 paths already enumerated in
// patterns.md "Structured-envelope discipline". No new ErrorCode: an invalid
// cursor is not semantically a time-range error, so reusing 206 would be a
// category error. The phase-d envelope normalization pass owns all
// Fastify-default 400s as one decision.
export class InvalidCursorError extends Error {
  readonly statusCode = 400
  constructor() {
    super('Invalid cursor')
    this.name = 'InvalidCursorError'
  }
}
