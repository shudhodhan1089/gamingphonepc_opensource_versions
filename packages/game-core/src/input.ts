import type { ActionName, ValidatedInput } from '@motion-arcade/protocol';

export interface SeatInputSnapshot {
  pressed: Partial<Record<ActionName, boolean>>;
  axes: Partial<Record<ActionName, number>>;
}

/**
 * Tracks per-seat sequence numbers, discards stale round IDs and duplicate
 * sequence numbers, and clears held inputs on disconnect or blur.
 */
export class InputTracker {
  private roundId: string;
  private readonly lastSeqBySeat = new Map<number, number>();
  private readonly seatStates = new Map<number, SeatInputSnapshot>();

  constructor(initialRoundId: string) {
    this.roundId = initialRoundId;
  }

  resetRound(roundId: string): void {
    this.roundId = roundId;
    this.lastSeqBySeat.clear();
    this.seatStates.clear();
  }

  ingest(seat: number, input: ValidatedInput): boolean {
    if (input.roundId !== this.roundId) {
      return false;
    }
    const prevSeq = this.lastSeqBySeat.get(seat);
    if (prevSeq !== undefined && input.seq <= prevSeq) {
      return false;
    }
    this.lastSeqBySeat.set(seat, input.seq);

    let snapshot = this.seatStates.get(seat);
    if (!snapshot) {
      snapshot = { pressed: {}, axes: {} };
      this.seatStates.set(seat, snapshot);
    }

    if (input.phase === 'press') {
      snapshot.pressed[input.action] = true;
    } else if (input.phase === 'release') {
      snapshot.pressed[input.action] = false;
    } else {
      snapshot.axes[input.action] = input.value;
    }
    return true;
  }

  clearSeat(seat: number): void {
    this.seatStates.set(seat, { pressed: {}, axes: {} });
  }

  getSeatState(seat: number): SeatInputSnapshot {
    return this.seatStates.get(seat) ?? { pressed: {}, axes: {} };
  }
}
