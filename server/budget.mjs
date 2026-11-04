// Official API Standard global pricing checked 2026-10-21:
// https://developers.openai.com/api/docs/pricing
// Conservative input rates include base input + the highest listed cache-write rate.
// Local text requests are restricted below 272K tokens. No hosted tools or regional endpoint.
export const PILOT_AUTHORIZED_USD = 25;
const rates = {
  "gpt-6-astra": { input: 35, output: 50 },
  "gpt-6.1-sol": { input: 7, output: 10 },
  "text-embedding-3-large": { input: 0.13, output: 0 },
};
export function budgetStatus(db) {
  const configured = Number(
    process.env.AI_PILOT_USD_LIMIT || PILOT_AUTHORIZED_USD,
  );
  const limit =
    Number.isFinite(configured) && configured > 0
      ? Math.min(PILOT_AUTHORIZED_USD, configured)
      : 0;
  const spent = Number(
    db
      .prepare(
        "SELECT coalesce(sum(coalesce(charged_usd,reserved_usd)),0) n FROM ai_costs",
      )
      .get().n,
  );
  return {
    limitUSD: limit,
    estimatedSpentAndReservedUSD: spent,
    remainingUSD: Math.max(0, limit - spent),
    pricingAsOf: "2026-10-21",
    basis:
      "Conservative estimate, including unresolved failed calls; not the provider invoice",
  };
}
export function estimateUSD(model, inputTokens, outputTokens) {
  const price = rates[model];
  if (!price)
    throw Object.assign(
      new Error(
        "This model has no reviewed price ceiling; update pricing before enabling it.",
      ),
      { status: 503 },
    );
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
export function reserveCost(db, usageId, model, inputTokens, outputTokens) {
  const estimate = estimateUSD(model, inputTokens, outputTokens),
    budget = budgetStatus(db);
  if (budget.limitUSD <= 0 || budget.remainingUSD < estimate)
    throw Object.assign(
      new Error(
        "The $25 cumulative AI pilot allowance cannot cover this request.",
      ),
      { status: 429 },
    );
  db.prepare("INSERT INTO ai_costs(usage_id,reserved_usd) VALUES (?,?)").run(
    usageId,
    estimate,
  );
  return estimate;
}
export function settleCost(db, usageId, model, usage) {
  if (!usage) return; // Retain the reservation when a call's billing is uncertain.
  const input = usage.input_tokens ?? usage.prompt_tokens,
    output = usage.output_tokens ?? 0;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return;
  const estimated = estimateUSD(model, input, output);
  db.prepare("UPDATE ai_costs SET charged_usd=? WHERE usage_id=?").run(
    estimated,
    usageId,
  );
}
