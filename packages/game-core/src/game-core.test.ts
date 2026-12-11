import { describe, expect, it } from 'vitest';
import { InputTracker, createSeededRng } from './index.js';

describe('game-core primitives', () => {
  it('produces deterministic sequences from the same seed', () => {
    const a = createSeededRng(42);
    const b = createSeededRng(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('rejects stale roundIds and duplicate sequence numbers, and clears held inputs', () => {
    const tracker = new InputTracker('round-1');
    expect(
      tracker.ingest(1, {
        roundId: 'round-0',
        seq: 1,
        action: 'ping_seat',
        phase: 'press',
        value: 1,
        clientTs: 100,
      }),
    ).toBe(false);

    expect(
      tracker.ingest(1, {
        roundId: 'round-1',
        seq: 1,
        action: 'ping_seat',
        phase: 'press',
        value: 1,
        clientTs: 100,
      }),
    ).toBe(true);

    expect(
      tracker.ingest(1, {
        roundId: 'round-1',
        seq: 1,
        action: 'ping_seat',
        phase: 'release',
        value: 0,
        clientTs: 105,
      }),
    ).toBe(false);

    expect(tracker.getSeatState(1).pressed.ping_seat).toBe(true);
    tracker.clearSeat(1);
    expect(tracker.getSeatState(1).pressed.ping_seat).toBeUndefined();
  });
});
