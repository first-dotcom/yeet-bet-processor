export interface Account {
  userId: string
  currency: string
  balance: bigint
}

export function canAfford(account: Account, amount: bigint): boolean {
  return account.balance >= amount
}
