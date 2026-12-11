export type BudgetPool = "reading" | "chat" | "user_pages" | "user_chat";

const WHAT: Record<BudgetPool, string> = {
  reading: "Today's reading budget",
  chat: "Today's chat budget",
  user_pages: "Your AI page reading for today",
  user_chat: "Your chat allowance for today",
};

/** A daily cap is reached. `resetAt` is the next 00:00 UTC, when the cap opens again. */
export class BudgetExhaustedError extends Error {
  readonly pool: BudgetPool;
  readonly resetAt: Date;

  constructor(pool: BudgetPool, resetAt: Date) {
    super(`${WHAT[pool]} is used up. It resets at ${resetAt.toISOString()}.`);
    this.name = "BudgetExhaustedError";
    this.pool = pool;
    this.resetAt = resetAt;
  }
}
