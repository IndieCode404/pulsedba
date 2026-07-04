/**
 * Spend forecasting: ordinary least-squares linear trend over daily totals,
 * projected to the end of the current month. Simple, explainable, and good
 * enough for "are we going to blow the budget?".
 */
export interface DailyTotal {
  dayTs: number; // start-of-day epoch seconds
  amount: number;
}

export function linearForecast(
  history: DailyTotal[],
  daysAhead: number,
): { projectedDaily: number; slopePerDay: number } {
  if (history.length === 0) return { projectedDaily: 0, slopePerDay: 0 };
  if (history.length === 1) return { projectedDaily: history[0].amount, slopePerDay: 0 };
  const n = history.length;
  const xs = history.map((_, i) => i);
  const ys = history.map((d) => d.amount);
  const sumX = xs.reduce((a, b) => a + b, 0);
  const sumY = ys.reduce((a, b) => a + b, 0);
  const sumXY = xs.reduce((a, x, i) => a + x * ys[i], 0);
  const sumXX = xs.reduce((a, x) => a + x * x, 0);
  const denom = n * sumXX - sumX * sumX;
  const slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
  const intercept = sumY / n - slope * (sumX / n);
  const projected = Math.max(0, intercept + slope * (n - 1 + daysAhead));
  return { projectedDaily: projected, slopePerDay: slope };
}

/** Project month-end total: actual month-to-date + forecast of remaining days. */
export function projectMonthEnd(history: DailyTotal[], now = new Date()): {
  monthToDate: number;
  projectedTotal: number;
  daysLeft: number;
} {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const today = now.getUTCDate();
  const daysLeft = daysInMonth - today;
  const mtd = history.filter((d) => d.dayTs >= monthStart).reduce((a, d) => a + d.amount, 0);
  const recent = history.slice(-14);
  let projectedRemaining = 0;
  for (let i = 1; i <= daysLeft; i++) {
    projectedRemaining += linearForecast(recent, i).projectedDaily;
  }
  return { monthToDate: mtd, projectedTotal: mtd + projectedRemaining, daysLeft };
}
