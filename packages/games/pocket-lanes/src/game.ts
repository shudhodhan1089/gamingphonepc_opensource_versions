import {
  type GameManifest,
  type GameModule,
  type SeatTickInput,
  createSeededRng,
} from '@motion-arcade/game-core';
import {
  POCKET_LANES_LAYOUT,
  type PlayerSeatInfo,
  type ResultsStanding,
  type ResultsSummary,
} from '@motion-arcade/protocol';

export const TOTAL_FRAMES = 3;
export const TOTAL_PINS = 10;
export const GUTTER_LIMIT_X = 0.82;
export const BALL_RADIUS = 0.11;
export const PIN_RADIUS = 0.065;
export const SETTLE_DURATION_TICKS = 45;

export interface PinState {
  id: number;
  x: number;
  y: number;
  knocked: boolean;
}

export interface FrameRecord {
  roll1: number | null;
  roll2: number | null;
  frameTotal: number;
  isStrike: boolean;
  isSpare: boolean;
}

export interface BowlerScoreState {
  seat: number;
  playerName: string;
  frames: FrameRecord[];
  totalScore: number;
}

export type BowlingSubPhase = 'aiming' | 'rolling' | 'settling' | 'finished';

export interface PocketLanesState {
  roundId: string;
  seed: number;
  subPhase: BowlingSubPhase;
  players: BowlerScoreState[];
  activePlayerIndex: number;
  currentFrame: number; // 0..2
  currentRoll: 1 | 2;
  aimX: number;
  triggerHeld: boolean;
  peakSwingPower: number;
  ball: {
    active: boolean;
    x: number;
    y: number;
    vx: number;
    vy: number;
    power: number;
    inGutter: boolean;
  };
  pins: PinState[];
  rollPinsKnocked: number;
  settleTicksRemaining: number;
  lastCallout: string;
  lastSeqBySeat: Record<number, number>;
  rngState: number;
}

const PIN_LAYOUT: ReadonlyArray<{ id: number; x: number; y: number }> = [
  { id: 1, x: 0, y: 0.82 },
  { id: 2, x: -0.11, y: 0.86 },
  { id: 3, x: 0.11, y: 0.86 },
  { id: 4, x: -0.22, y: 0.9 },
  { id: 5, x: 0, y: 0.9 },
  { id: 6, x: 0.22, y: 0.9 },
  { id: 7, x: -0.33, y: 0.94 },
  { id: 8, x: -0.11, y: 0.94 },
  { id: 9, x: 0.11, y: 0.94 },
  { id: 10, x: 0.33, y: 0.94 },
];

export const POCKET_LANES_MANIFEST: GameManifest = {
  id: 'pocket-lanes',
  title: 'Pocket Lanes',
  minPlayers: 1,
  maxPlayers: 4,
  controlLayout: POCKET_LANES_LAYOUT,
  description: 'Three frames of ten-pin bowling. Aim, swing or swipe to roll!',
};

function createFreshPins(): PinState[] {
  return PIN_LAYOUT.map((p) => ({
    id: p.id,
    x: p.x,
    y: p.y,
    knocked: false,
  }));
}

function createEmptyFrames(): FrameRecord[] {
  return Array.from({ length: TOTAL_FRAMES }, () => ({
    roll1: null,
    roll2: null,
    frameTotal: 0,
    isStrike: false,
    isSpare: false,
  }));
}

function cloneState(state: PocketLanesState): PocketLanesState {
  return {
    ...state,
    players: state.players.map((p) => ({
      ...p,
      frames: p.frames.map((f) => ({ ...f })),
    })),
    ball: { ...state.ball },
    pins: state.pins.map((pin) => ({ ...pin })),
    lastSeqBySeat: { ...state.lastSeqBySeat },
  };
}

function launchBall(state: PocketLanesState, rawPower: number): void {
  const power = Math.max(0.35, Math.min(1, rawPower));
  const startX = Math.max(-0.95, Math.min(0.95, state.aimX));
  const inGutter = Math.abs(startX) > GUTTER_LIMIT_X;
  state.subPhase = 'rolling';
  state.triggerHeld = false;
  state.peakSwingPower = 0;
  state.rollPinsKnocked = 0;
  state.ball = {
    active: true,
    x: startX,
    y: 0.04,
    vx: inGutter ? 0 : -startX * 0.0012,
    vy: 0.012 + power * 0.014,
    power,
    inGutter,
  };
  state.lastCallout = inGutter ? 'GUTTER BALL!' : 'ROLLING...';
}

function advanceTurn(state: PocketLanesState): void {
  const activePlayer = state.players[state.activePlayerIndex];
  if (!activePlayer) {
    state.subPhase = 'finished';
    return;
  }

  const currentFrameRecord = activePlayer.frames[state.currentFrame];
  const needsSecondRoll =
    state.currentRoll === 1 &&
    currentFrameRecord !== undefined &&
    !currentFrameRecord.isStrike;

  if (needsSecondRoll) {
    state.currentRoll = 2;
    state.subPhase = 'aiming';
    state.aimX = 0;
    return;
  }

  // Move to next player in the same frame, or next frame
  state.pins = createFreshPins();
  state.currentRoll = 1;
  state.aimX = 0;

  if (state.activePlayerIndex + 1 < state.players.length) {
    state.activePlayerIndex += 1;
    state.subPhase = 'aiming';
    return;
  }

  if (state.currentFrame + 1 < TOTAL_FRAMES) {
    state.currentFrame += 1;
    state.activePlayerIndex = 0;
    state.subPhase = 'aiming';
    return;
  }

  state.subPhase = 'finished';
}

export function createPocketLanesModule(roundId = 'round-1'): GameModule<PocketLanesState> {
  return {
    manifest: POCKET_LANES_MANIFEST,

    create(seed: number, players: PlayerSeatInfo[]): PocketLanesState {
      const normalizedPlayers =
        players.length > 0
          ? [...players].sort((a, b) => a.seat - b.seat)
          : [{ seat: 1, playerName: 'Player 1', connected: true, ready: true }];

      return {
        roundId,
        seed,
        subPhase: 'aiming',
        players: normalizedPlayers.map((p) => ({
          seat: p.seat,
          playerName: p.playerName,
          frames: createEmptyFrames(),
          totalScore: 0,
        })),
        activePlayerIndex: 0,
        currentFrame: 0,
        currentRoll: 1,
        aimX: 0,
        triggerHeld: false,
        peakSwingPower: 0,
        ball: {
          active: false,
          x: 0,
          y: 0.04,
          vx: 0,
          vy: 0,
          power: 0,
          inGutter: false,
        },
        pins: createFreshPins(),
        rollPinsKnocked: 0,
        settleTicksRemaining: 0,
        lastCallout: 'AIM & BOWL!',
        lastSeqBySeat: {},
        rngState: (seed >>> 0) || 1,
      };
    },

    step(prevState: PocketLanesState, inputs: readonly SeatTickInput[]): PocketLanesState {
      if (prevState.subPhase === 'finished') {
        return prevState;
      }

      const state = cloneState(prevState);
      const activeBowler = state.players[state.activePlayerIndex];
      if (!activeBowler) {
        state.subPhase = 'finished';
        return state;
      }

      // Process inputs only for the currently active seat during aiming
      for (const { seat, input } of inputs) {
        if (input.roundId !== state.roundId) continue;
        const prevSeq = state.lastSeqBySeat[seat];
        if (prevSeq !== undefined && input.seq <= prevSeq) continue;
        state.lastSeqBySeat[seat] = input.seq;

        if (seat !== activeBowler.seat || state.subPhase !== 'aiming') {
          continue;
        }

        if (input.action === 'aim_x' && input.phase === 'value') {
          state.aimX = Math.max(-0.95, Math.min(0.95, input.value));
        } else if (input.action === 'primary' && input.phase === 'press') {
          state.triggerHeld = true;
          state.peakSwingPower = 0;
        } else if (input.action === 'swing' && input.phase === 'value') {
          if (state.triggerHeld) {
            state.peakSwingPower = Math.max(state.peakSwingPower, Math.abs(input.value));
          }
        } else if (input.action === 'primary' && input.phase === 'release') {
          if (state.triggerHeld) {
            launchBall(state, state.peakSwingPower > 0.15 ? state.peakSwingPower : 0.78);
          }
        } else if (
          input.action === 'roll' &&
          (input.phase === 'value' || input.phase === 'press')
        ) {
          launchBall(state, input.value > 0.1 ? input.value : 0.78);
        }
      }

      if (state.subPhase === 'rolling' && state.ball.active) {
        state.ball.x += state.ball.vx;
        state.ball.y += state.ball.vy;

        if (Math.abs(state.ball.x) > GUTTER_LIMIT_X) {
          state.ball.inGutter = true;
        }

        if (!state.ball.inGutter) {
          const hitRadiusSq = (BALL_RADIUS + PIN_RADIUS) ** 2;
          const rng = createSeededRng(state.rngState);
          const newlyKnocked: PinState[] = [];

          for (const pin of state.pins) {
            if (pin.knocked) continue;
            const dx = state.ball.x - pin.x;
            const dy = state.ball.y - pin.y;
            if (dx * dx + dy * dy <= hitRadiusSq) {
              pin.knocked = true;
              state.rollPinsKnocked += 1;
              newlyKnocked.push(pin);
            }
          }

          // Deterministic multi-row chain reaction from struck pins to back rows
          if (newlyKnocked.length > 0) {
            const scatterWidth = 0.16 * (0.65 + 0.55 * state.ball.power);
            const pocketFlush = Math.abs(state.ball.x) <= 0.08 && state.ball.power >= 0.92;
            const queue = [...newlyKnocked];
            while (queue.length > 0) {
              const struck = queue.shift()!;
              for (const other of state.pins) {
                if (other.knocked) continue;
                const dy = other.y - struck.y;
                const dx = Math.abs(other.x - struck.x);
                if (dy > 0.01 && dy <= 0.06 && dx <= scatterWidth) {
                  const chance = pocketFlush ? 1.0 : 0.62 + 0.32 * state.ball.power;
                  if (rng() < chance) {
                    other.knocked = true;
                    state.rollPinsKnocked += 1;
                    queue.push(other);
                  }
                }
              }
            }
            state.rngState = Math.floor(rng() * 0xffffffff) >>> 0 || 1;
          }
        }

        if (state.ball.y >= 1.02) {
          state.ball.active = false;
          const frame = activeBowler.frames[state.currentFrame]!;
          if (state.currentRoll === 1) {
            frame.roll1 = state.rollPinsKnocked;
            frame.frameTotal = state.rollPinsKnocked;
            frame.isStrike = state.rollPinsKnocked === TOTAL_PINS;
            if (frame.isStrike) {
              state.lastCallout = 'STRIKE!';
            } else if (state.rollPinsKnocked === 0) {
              state.lastCallout = 'MISS!';
            } else {
              state.lastCallout = `+${state.rollPinsKnocked} PINS`;
            }
          } else {
            frame.roll2 = state.rollPinsKnocked;
            frame.frameTotal = (frame.roll1 ?? 0) + state.rollPinsKnocked;
            frame.isSpare = frame.frameTotal === TOTAL_PINS;
            if (frame.isSpare) {
              state.lastCallout = 'SPARE!';
            } else if (state.rollPinsKnocked === 0) {
              state.lastCallout = 'MISS!';
            } else {
              state.lastCallout = `+${state.rollPinsKnocked} PINS`;
            }
          }

          activeBowler.totalScore = activeBowler.frames.reduce(
            (sum, f) => sum + f.frameTotal,
            0,
          );
          state.subPhase = 'settling';
          state.settleTicksRemaining = SETTLE_DURATION_TICKS;
        }
      } else if (state.subPhase === 'settling') {
        state.settleTicksRemaining -= 1;
        if (state.settleTicksRemaining <= 0) {
          advanceTurn(state);
        }
      }

      return state;
    },

    getResult(state: PocketLanesState): ResultsSummary | null {
      if (state.subPhase !== 'finished') {
        return null;
      }
      const sorted = [...state.players].sort((a, b) => {
        if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
        return a.seat - b.seat;
      });

      const standings: ResultsStanding[] = [];
      let currentRank = 1;
      for (let i = 0; i < sorted.length; i++) {
        const player = sorted[i]!;
        if (i > 0 && player.totalScore < sorted[i - 1]!.totalScore) {
          currentRank = i + 1;
        }
        standings.push({
          seat: player.seat,
          playerName: player.playerName,
          score: player.totalScore,
          rank: currentRank,
        });
      }

      const topScore = standings[0]?.score ?? 0;
      const topTiedCount = standings.filter((s) => s.score === topScore).length;

      return {
        gameId: POCKET_LANES_MANIFEST.id,
        roundId: state.roundId,
        standings,
        tie: topTiedCount > 1,
        notes: 'Three-frame ten-pin bowling pins-down total.',
      };
    },
  };
}
