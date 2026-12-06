export type FailureOutcome = 'RETRY_SCHEDULED' | 'PERMANENTLY_FAILED';

export function attemptBudget(maxAttempts: number, configuredMaxAttempts: number): number {
  return Math.min(maxAttempts, configuredMaxAttempts);
}

export function isAttemptBudgetExhausted(
  attemptsInCurrentCycle: number,
  maxAttempts: number,
  configuredMaxAttempts: number,
): boolean {
  return attemptsInCurrentCycle >= attemptBudget(maxAttempts, configuredMaxAttempts);
}

export function decideFailureOutcome(
  attemptsInCurrentCycle: number,
  maxAttempts: number,
  configuredMaxAttempts: number,
): FailureOutcome {
  return isAttemptBudgetExhausted(attemptsInCurrentCycle, maxAttempts, configuredMaxAttempts)
    ? 'PERMANENTLY_FAILED'
    : 'RETRY_SCHEDULED';
}

export function calculateBackoffMs(
  attemptsInCurrentCycle: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterFactor: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attemptsInCurrentCycle - 1);
  const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** exponent));
  const jitterMultiplier = 1 + ((random() * 2 - 1) * jitterFactor);
  return Math.min(maxDelayMs, Math.max(0, Math.round(exponentialDelay * jitterMultiplier)));
}