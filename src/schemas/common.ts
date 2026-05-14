import { Type } from '@sinclair/typebox'

export const UserId = Type.String({ minLength: 1, maxLength: 256 })
export const Currency = Type.String({ minLength: 1, maxLength: 16 })
