/**
 * Bundled LLM price table (USD per 1M tokens) for local token-cost estimation.
 * Prices change — this table is user-editable via Settings (setting key
 * 'cost.llm.pricing' overrides) and community-updatable via PRs.
 * Snapshot: mid-2026 list prices.
 */
export interface LlmPrice {
  provider: string;
  model: string;
  inputPerM: number;
  outputPerM: number;
}

export const LLM_PRICES: LlmPrice[] = [
  { provider: 'anthropic', model: 'claude-fable-5', inputPerM: 22, outputPerM: 110 },
  { provider: 'anthropic', model: 'claude-opus-4-8', inputPerM: 15, outputPerM: 75 },
  { provider: 'anthropic', model: 'claude-sonnet-5', inputPerM: 3, outputPerM: 15 },
  { provider: 'anthropic', model: 'claude-haiku-4-5', inputPerM: 1, outputPerM: 5 },
  { provider: 'openai', model: 'gpt-4o', inputPerM: 2.5, outputPerM: 10 },
  { provider: 'openai', model: 'gpt-4o-mini', inputPerM: 0.15, outputPerM: 0.6 },
  { provider: 'openai', model: 'o3', inputPerM: 2, outputPerM: 8 },
];

export function findPrice(
  provider: string,
  model: string,
  overrides?: LlmPrice[],
): LlmPrice | null {
  const table = overrides?.length ? overrides : LLM_PRICES;
  const norm = model.toLowerCase();
  return (
    table.find((p) => p.provider === provider && norm.startsWith(p.model)) ??
    table.find((p) => norm.startsWith(p.model)) ??
    null
  );
}

/** Cost in USD for a token usage record. */
export function tokenCost(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  overrides?: LlmPrice[],
): number | null {
  const p = findPrice(provider, model, overrides);
  if (!p) return null;
  return (inputTokens / 1e6) * p.inputPerM + (outputTokens / 1e6) * p.outputPerM;
}
