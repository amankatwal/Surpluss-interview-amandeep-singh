import { setTimeout as delay } from 'node:timers/promises';

const MAX_TIMER_DELAY_MS = 2_147_483_647;
type SimulationDelay = (milliseconds: number, signal: AbortSignal) => Promise<void>;

export type Simulation =
  | { kind: 'ok' }
  | { kind: 'always_fail' }
  | { kind: 'fail_then_succeed'; failures: bigint }
  | { kind: 'slow'; durationSeconds: bigint };

export class SimulationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimulationError';
  }
}

export function parseSimulation(value: unknown): Simulation {
  if (value === undefined || value === null || value === 'ok') {
    return { kind: 'ok' };
  }

  if (value === 'always_fail') {
    return { kind: 'always_fail' };
  }

  if (typeof value !== 'string') {
    throw new SimulationError('Unsupported simulation mode');
  }

  const failMatch = /^fail_then_succeed:(\d+)$/.exec(value);
  if (failMatch) {
    return { kind: 'fail_then_succeed', failures: BigInt(failMatch[1]!) };
  }

  const slowMatch = /^slow:(\d+)$/.exec(value);
  if (slowMatch) {
    return { kind: 'slow', durationSeconds: BigInt(slowMatch[1]!) };
  }

  throw new SimulationError('Unsupported simulation mode');
}

export function shouldSimulationFail(simulation: Simulation, attemptNumber: number): boolean {
  if (simulation.kind === 'always_fail') {
    return true;
  }

  return simulation.kind === 'fail_then_succeed'
    && BigInt(attemptNumber) <= simulation.failures;
}

export async function executeSimulation(
  simulation: Simulation,
  attemptNumber: number,
  signal: AbortSignal,
  wait: SimulationDelay = async (milliseconds, abortSignal) => {
    await delay(milliseconds, undefined, { signal: abortSignal });
  },
): Promise<void> {
  if (simulation.kind === 'slow') {
    let remainingMs = simulation.durationSeconds * 1_000n;
    while (remainingMs > 0n) {
      const currentDelay = Number(remainingMs > BigInt(MAX_TIMER_DELAY_MS)
        ? BigInt(MAX_TIMER_DELAY_MS)
        : remainingMs);
      await wait(currentDelay, signal);
      remainingMs -= BigInt(currentDelay);
    }
  }

  if (shouldSimulationFail(simulation, attemptNumber)) {
    throw new SimulationError(`Simulated ${simulation.kind} failure`);
  }
}