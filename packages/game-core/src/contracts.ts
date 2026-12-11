import type { ControlLayout, PlayerSeatInfo, ResultsSummary, ValidatedInput } from '@motion-arcade/protocol';

export const FIXED_TICK_HZ = 60 as const;
export const FIXED_DT_MS = 1000 / FIXED_TICK_HZ;
export const AXIS_COALESCE_HZ = 30 as const;

export interface GameManifest {
  id: string;
  title: string;
  minPlayers: number;
  maxPlayers: number;
  controlLayout: ControlLayout;
  description: string;
}

export interface SeatTickInput {
  seat: number;
  input: ValidatedInput;
}

export interface GameModule<TState> {
  readonly manifest: GameManifest;
  create(seed: number, players: PlayerSeatInfo[]): TState;
  step(state: TState, inputs: readonly SeatTickInput[], tick: number): TState;
  getResult(state: TState): ResultsSummary | null;
  render?(state: TState): void;
  dispose?(): void;
}
