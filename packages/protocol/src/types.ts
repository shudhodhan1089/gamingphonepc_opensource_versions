export const PROTOCOL_VERSION = 1 as const;
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_SEATS = 4;
export const MIN_SEAT = 1;
export const HOST_GRACE_MS = 30_000;
export const CONTROLLER_GRACE_MS = 30_000;
export const ROOM_CODE_LENGTH = 4;
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const ACTION_NAMES = [
  'ping_seat',
  'primary',
  'secondary',
  'jump',
  'bump',
  'brake',
  'interact',
  'flip',
  'recenter',
  'steer',
  'move_x',
  'move_y',
  'aim_x',
  'aim_y',
  'swing',
  'roll',
  'dpad',
] as const;

export type ActionName = (typeof ACTION_NAMES)[number];

export const INPUT_PHASES = ['press', 'release', 'value'] as const;
export type InputPhase = (typeof INPUT_PHASES)[number];

export type RoomStatus = 'lobby' | 'countdown' | 'playing' | 'results';

export type ControlKind = 'button' | 'dpad' | 'pad' | 'tilt' | 'slider' | 'swipe';

export interface ControlDescriptor {
  id: string;
  action: ActionName;
  kind: ControlKind;
  label: string;
}

export interface ControlLayout {
  layoutId: string;
  title: string;
  prompt: string;
  controls: ControlDescriptor[];
}

export const LOBBY_PING_LAYOUT: ControlLayout = {
  layoutId: 'lobby-ping',
  title: 'Pairing Check',
  prompt: 'Press and hold Light Up Seat to test your seat on the host screen.',
  controls: [
    {
      id: 'ping-seat-btn',
      action: 'ping_seat',
      kind: 'button',
      label: 'Light Up Seat',
    },
  ],
};

export const POCKET_LANES_LAYOUT: ControlLayout = {
  layoutId: 'pocket-lanes',
  title: 'Pocket Lanes',
  prompt: 'Aim on the slider, then swipe up or swing with the trigger to bowl.',
  controls: [
    { id: 'aim-slider', action: 'aim_x', kind: 'slider', label: 'Aim Lane' },
    { id: 'roll-swipe', action: 'roll', kind: 'swipe', label: 'Swipe Up to Bowl' },
    { id: 'swing-trigger', action: 'primary', kind: 'button', label: 'Hold & Swing' },
  ],
};

export interface PlayerSeatInfo {
  seat: number;
  playerName: string;
  connected: boolean;
  ready: boolean;
}

export interface RosterSnapshot {
  code: string;
  hostConnected: boolean;
  status: RoomStatus;
  selectedGameId: string;
  roundId: string;
  maxSeats: number;
  players: PlayerSeatInfo[];
}

export interface ValidatedInput {
  roundId: string;
  seq: number;
  action: ActionName;
  phase: InputPhase;
  value: number;
  clientTs: number;
}

export interface ResultsStanding {
  seat: number;
  playerName: string;
  score: number;
  rank: number;
}

export interface ResultsSummary {
  gameId: string;
  roundId: string;
  standings: ResultsStanding[];
  tie: boolean;
  notes?: string;
}

export type ProtocolErrorCode =
  | 'VERSION_MISMATCH'
  | 'INVALID_PAYLOAD'
  | 'PAYLOAD_TOO_LARGE'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'ROOM_EXPIRED'
  | 'ROUND_IN_PROGRESS'
  | 'INVALID_TOKEN'
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED'
  | 'SESSION_REPLACED';

export type ClientMessage =
  | {
      type: 'create';
      protocolVersion: number;
      gameId?: string;
      hostToken?: string;
    }
  | {
      type: 'join';
      protocolVersion: number;
      code: string;
      playerName?: string;
    }
  | {
      type: 'resume';
      protocolVersion: number;
      code: string;
      reconnectToken: string;
    }
  | {
      type: 'ready';
      protocolVersion: number;
      ready: boolean;
    }
  | {
      type: 'select_game';
      protocolVersion: number;
      gameId: string;
    }
  | {
      type: 'start';
      protocolVersion: number;
      gameId?: string;
    }
  | {
      type: 'end_round';
      protocolVersion: number;
      summary: ResultsSummary;
    }
  | {
      type: 'rematch';
      protocolVersion: number;
    }
  | {
      type: 'return_lobby';
      protocolVersion: number;
    }
  | {
      type: 'input';
      protocolVersion: number;
      roundId: string;
      seq: number;
      action: ActionName;
      phase: InputPhase;
      value: number;
      clientTs: number;
    }
  | {
      type: 'pause';
      protocolVersion: number;
      paused: boolean;
    }
  | {
      type: 'leave';
      protocolVersion: number;
    }
  | {
      type: 'feedback';
      protocolVersion: number;
      seat?: number;
      state: Record<string, unknown>;
    }
  | {
      type: 'ping';
      protocolVersion: number;
      clientTs: number;
    };

export type ServerMessage =
  | {
      type: 'created';
      protocolVersion: number;
      code: string;
      hostToken: string;
      hostGraceMs: number;
      roster: RosterSnapshot;
    }
  | {
      type: 'joined';
      protocolVersion: number;
      role: 'controller';
      code: string;
      seat: number;
      playerName: string;
      reconnectToken: string;
      roster: RosterSnapshot;
      layout: ControlLayout;
    }
  | {
      type: 'roster';
      protocolVersion: number;
      roster: RosterSnapshot;
    }
  | {
      type: 'layout';
      protocolVersion: number;
      gameId: string;
      layout: ControlLayout;
    }
  | {
      type: 'countdown';
      protocolVersion: number;
      seconds: number;
      roundId: string;
    }
  | {
      type: 'round_started';
      protocolVersion: number;
      gameId: string;
      roundId: string;
      seed: number;
      layout: ControlLayout;
      players: PlayerSeatInfo[];
    }
  | {
      type: 'host_input';
      protocolVersion: number;
      seat: number;
      input: ValidatedInput;
    }
  | {
      type: 'feedback';
      protocolVersion: number;
      seat?: number;
      state: Record<string, unknown>;
    }
  | {
      type: 'results';
      protocolVersion: number;
      roundId: string;
      summary: ResultsSummary;
    }
  | {
      type: 'error';
      protocolVersion: number;
      code: ProtocolErrorCode;
      message: string;
      fatal?: boolean;
    }
  | {
      type: 'pong';
      protocolVersion: number;
      clientTs: number;
      serverTs: number;
    };
