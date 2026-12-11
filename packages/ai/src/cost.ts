import { PRICES, type Price } from "./models.js";

/** USD for one call. Throws for a model without a recorded price, so nothing is metered as $0 by mistake. */
export function costOf(model: string, inputTokens: number, outputTokens: number): number {
  const price: Price | undefined = Object.hasOwn(PRICES, model) ? (PRICES as Record<string, Price>)[model] : undefined;
  if (!price) throw new Error(`No price is recorded for model "${model}".`);
  if (!(inputTokens >= 0 && outputTokens >= 0)) throw new RangeError("Token counts must be zero or more.");
  return (inputTokens * price.inPerM + outputTokens * price.outPerM) / 1_000_000;
}
