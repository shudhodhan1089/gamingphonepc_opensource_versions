import { describe, expect, it } from 'vitest';
import { type ReplayInputFrame, runReplay } from '@motion-arcade/game-core';
import type { PlayerSeatInfo } from '@motion-arcade/protocol';
import { createPocketLanesModule } from './game.js';

function makeInput(
  roundId: string,
  seq: number,
  action: 'aim_x' | 'roll',
  value: number,
) {
  return {
    roundId,
    seq,
    action,
    phase: 'value' as const,
    value,
    clientTs: seq * 16,
  };
}

describe('G01 Pocket Lanes', () => {
  it('ends frame on strike, leaves pins on miss, never double-scores knocked pins, and replays identically', () => {
    const mod = createPocketLanesModule('r-g01');
    const players: PlayerSeatInfo[] = [
      { seat: 1, playerName: 'Alice', connected: true, ready: true },
      { seat: 2, playerName: 'Bob', connected: true, ready: true },
    ];

    let tick = 0;
    let state = mod.create(12345, players);

    // Frame 1, P1 Roll 1: dead-center full power strike
    state = mod.step(
      state,
      [
        { seat: 1, input: makeInput('r-g01', 1, 'aim_x', 0) },
        { seat: 1, input: makeInput('r-g01', 2, 'roll', 1) },
      ],
      tick++,
    );
    for (let t = 0; t < 200 && state.subPhase !== 'aiming'; t++) {
      state = mod.step(state, [], tick++);
    }
    const p1Frame1 = state.players[0]!.frames[0]!;
    expect(p1Frame1.isStrike).toBe(true);
    expect(p1Frame1.roll1).toBe(10);
    expect(p1Frame1.roll2).toBeNull();
    // Strike ends frame immediately and advances to Seat 2
    expect(state.players[state.activePlayerIndex]!.seat).toBe(2);

    // Frame 1, P2 Roll 1: gutter miss (aimX = 0.95)
    state = mod.step(
      state,
      [
        { seat: 2, input: makeInput('r-g01', 1, 'aim_x', 0.95) },
        { seat: 2, input: makeInput('r-g01', 2, 'roll', 0.8) },
      ],
      tick++,
    );
    for (let t = 0; t < 200 && state.subPhase !== 'aiming'; t++) {
      state = mod.step(state, [], tick++);
    }
    expect(state.players[1]!.frames[0]!.roll1).toBe(0);
    // Miss leaves all 10 pins standing and stays on Seat 2 Roll 2
    expect(state.pins.every((pin) => !pin.knocked)).toBe(true);
    expect(state.currentRoll).toBe(2);

    // Frame 1, P2 Roll 2: slight right offset (knocks some pins)
    state = mod.step(
      state,
      [
        { seat: 2, input: makeInput('r-g01', 3, 'aim_x', 0.25) },
        { seat: 2, input: makeInput('r-g01', 4, 'roll', 0.6) },
      ],
      tick++,
    );
    for (let t = 0; t < 200 && state.subPhase !== 'aiming'; t++) {
      state = mod.step(state, [], tick++);
    }
    expect(state.players[1]!.frames[0]!.frameTotal).toBeLessThanOrEqual(10);

    // Replay fixture check: identical seed + inputs produce identical scores
    const frames: ReplayInputFrame[] = [
      { tick: 1, seat: 1, input: makeInput('r-g01', 1, 'aim_x', 0.15) },
      { tick: 2, seat: 1, input: makeInput('r-g01', 2, 'roll', 0.5) },
      { tick: 150, seat: 1, input: makeInput('r-g01', 3, 'aim_x', 0.15) },
      { tick: 151, seat: 1, input: makeInput('r-g01', 4, 'roll', 0.5) },
    ];
    const runA = runReplay(
      createPocketLanesModule('r-g01'),
      777,
      [players[0]!],
      frames,
      400,
    );
    const runB = runReplay(
      createPocketLanesModule('r-g01'),
      777,
      [players[0]!],
      frames,
      400,
    );
    expect(runA.finalState.players[0]!.frames[0]).toEqual(
      runB.finalState.players[0]!.frames[0],
    );
    // Two rolls cannot score the same pin twice (total <= 10)
    expect(runA.finalState.players[0]!.frames[0]!.frameTotal).toBeLessThanOrEqual(10);
  });

  it('completes 3 frames for 2 players and reports equal totals as a tie', () => {
    const players: PlayerSeatInfo[] = [
      { seat: 1, playerName: 'Alice', connected: true, ready: true },
      { seat: 2, playerName: 'Bob', connected: true, ready: true },
    ];
    const mod = createPocketLanesModule('r-tie');
    let state = mod.create(99, players);
    const seqs: Record<number, number> = { 1: 0, 2: 0 };

    for (let stepIdx = 0; stepIdx < 3000 && state.subPhase !== 'finished'; stepIdx++) {
      if (state.subPhase === 'aiming') {
        const seat = state.players[state.activePlayerIndex]!.seat;
        seqs[seat] = (seqs[seat] ?? 0) + 1;
        const aimSeq = seqs[seat]!;
        seqs[seat] = aimSeq + 1;
        const rollSeq = seqs[seat]!;
        state = mod.step(
          state,
          [
            { seat, input: makeInput('r-tie', aimSeq, 'aim_x', 0) },
            { seat, input: makeInput('r-tie', rollSeq, 'roll', 1) },
          ],
          stepIdx,
        );
      } else {
        state = mod.step(state, [], stepIdx);
      }
    }

    const result = mod.getResult(state);
    expect(result).not.toBeNull();
    expect(result!.tie).toBe(true);
    expect(result!.standings.map((s) => s.rank)).toEqual([1, 1]);
    expect(result!.standings[0]!.score).toBe(30);
    expect(result!.standings[1]!.score).toBe(30);
  });
});
