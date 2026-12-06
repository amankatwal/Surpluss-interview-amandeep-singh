import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  executeSimulation,
  parseSimulation,
  shouldSimulationFail,
  SimulationError,
} from './simulation.js';

test('defaults a missing simulation to success', () => {
  assert.deepEqual(parseSimulation(undefined), { kind: 'ok' });
});

test('parses all supported simulation modes without narrowing counts', () => {
  assert.deepEqual(parseSimulation('always_fail'), { kind: 'always_fail' });
  assert.deepEqual(parseSimulation('fail_then_succeed:99999999999999999999'), {
    kind: 'fail_then_succeed',
    failures: 99_999_999_999_999_999_999n,
  });
  assert.deepEqual(parseSimulation('slow:30'), { kind: 'slow', durationSeconds: 30n });
});

test('fail_then_succeed counts monotonic attempt numbers', () => {
  const simulation = parseSimulation('fail_then_succeed:2');

  assert.equal(shouldSimulationFail(simulation, 1), true);
  assert.equal(shouldSimulationFail(simulation, 2), true);
  assert.equal(shouldSimulationFail(simulation, 3), false);
});

test('always_fail never succeeds and ok does not fail', () => {
  assert.equal(shouldSimulationFail(parseSimulation('always_fail'), 5), true);
  assert.equal(shouldSimulationFail(parseSimulation('ok'), 1), false);
});

test('rejects malformed simulation modes with a sanitized error', () => {
  assert.throws(() => parseSimulation('slow:-1'), SimulationError);
  assert.throws(() => parseSimulation({ private: 'payload' }), /Unsupported simulation mode/);
});

test('slow simulation waits for N seconds before succeeding', async () => {
  const waits: number[] = [];
  await executeSimulation(parseSimulation('slow:2'), 1, new AbortController().signal, async (milliseconds) => {
    waits.push(milliseconds);
  });
  assert.deepEqual(waits, [2_000]);
});

test('always_fail execution raises a safe simulation error', async () => {
  await assert.rejects(
    executeSimulation(parseSimulation('always_fail'), 1, new AbortController().signal),
    /Simulated always_fail failure/,
  );
});