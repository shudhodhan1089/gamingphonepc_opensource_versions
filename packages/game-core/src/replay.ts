import type { PlayerSeatInfo, ResultsSummary, ValidatedInput } from '@motion-arcade/protocol';
import type { GameModule, SeatTickInput } from './contracts.js';

export interface ReplayInputFrame {
  tick: number;
  seat: number;
  input: ValidatedInput;
}

export interface ReplayExecutionResult<TState> {
  finalState: TState;
  result: ResultsSummary | null;
  ticksExecuted: number;
}

/**
 * Runs a GameModule headlessly over deterministic tick-stamped inputs for CI
 * replay fixture verification.
 */
export function runReplay<TState>(
  module: GameModule<TState>,
  seed: number,
  players: PlayerSeatInfo[],
  frames: readonly ReplayInputFrame[],
  maxTicks: number,
): ReplayExecutionResult<TState> {
  const byTick = new Map<number, SeatTickInput[]>();
  for (const frame of frames) {
    const list = byTick.get(frame.tick) ?? [];
    list.push({ seat: frame.seat, input: frame.input });
    byTick.set(frame.tick, list);
  }

  let state = module.create(seed, players);
  let ticksExecuted = 0;

  for (let tick = 0; tick < maxTicks; tick++) {
    const tickInputs = byTick.get(tick) ?? [];
    state = module.step(state, tickInputs, tick);
    ticksExecuted = tick + 1;
    const result = module.getResult(state);
    if (result) {
      return { finalState: state, result, ticksExecuted };
    }
  }

  return {
    finalState: state,
    result: module.getResult(state),
    ticksExecuted,
  };
}
