import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptBudget,
  calculateBackoffMs,
  decideFailureOutcome,
  isAttemptBudgetExhausted,
} from './retry.js';

test('applies the lower of the per-event and worker attempt limits', () => {
  assert.equal(attemptBudget(5, 3), 3);
  assert.equal(attemptBudget(2, 5), 2);
  assert.equal(isAttemptBudgetExhausted(2, 5, 5), false);
  assert.equal(isAttemptBudgetExhausted(3, 5, 3), true);
});

test('chooses retry or permanent failure at the current-cycle budget', () => {
  assert.equal(decideFailureOutcome(1, 3, 5), 'RETRY_SCHEDULED');
  assert.equal(decideFailureOutcome(3, 5, 3), 'PERMANENTLY_FAILED');
});

test('calculates exponential backoff with symmetric jitter and a hard cap', () => {
  assert.equal(calculateBackoffMs(1, 1_000, 60_000, 0.2, () => 0.5), 1_000);
  assert.equal(calculateBackoffMs(1, 1_000, 60_000, 0.2, () => 0), 800);
  assert.equal(calculateBackoffMs(1, 1_000, 60_000, 0.2, () => 1), 1_200);
  assert.equal(calculateBackoffMs(20, 1_000, 60_000, 0.2, () => 1), 60_000);
});