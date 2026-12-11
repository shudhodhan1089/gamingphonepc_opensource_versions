import {
  ACTION_NAMES,
  type ActionName,
  type ClientMessage,
  INPUT_PHASES,
  type InputPhase,
  MAX_PAYLOAD_BYTES,
  MAX_SEATS,
  MIN_SEAT,
  PROTOCOL_VERSION,
  type ProtocolErrorCode,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type ServerMessage,
} from './types.js';

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ProtocolErrorCode; message: string };

const ACTION_SET = new Set<string>(ACTION_NAMES);
const PHASE_SET = new Set<string>(INPUT_PHASES);
const CODE_CHAR_SET = new Set<string>(ROOM_CODE_ALPHABET.split(''));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidRoomCode(raw: string): boolean {
  const normalized = normalizeRoomCode(raw);
  if (normalized.length !== ROOM_CODE_LENGTH) {
    return false;
  }
  for (const ch of normalized) {
    if (!CODE_CHAR_SET.has(ch)) {
      return false;
    }
  }
  return true;
}

export function sanitizePlayerName(raw: unknown, fallbackSeat?: number): string {
  if (typeof raw !== 'string') {
    return fallbackSeat !== undefined ? `Player ${fallbackSeat}` : 'Player';
  }
  const cleaned = raw.replace(/[\r\n\t]/g, ' ').trim().slice(0, 20);
  if (cleaned.length === 0) {
    return fallbackSeat !== undefined ? `Player ${fallbackSeat}` : 'Player';
  }
  return cleaned;
}

export function clampNormalizedValue(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(-1, Math.min(1, value));
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  if (utf8ByteLength(raw) > MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: `Payload exceeds ${MAX_PAYLOAD_BYTES} bytes.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Malformed JSON payload.',
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Message must be a JSON object.',
    };
  }

  if (parsed.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'VERSION_MISMATCH',
      message: `Unsupported protocol version. Expected v${PROTOCOL_VERSION}; please reload.`,
    };
  }

  const type = parsed.type;
  if (typeof type !== 'string') {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Missing message type.' };
  }

  switch (type) {
    case 'create': {
      const msg: ClientMessage = { type: 'create', protocolVersion: PROTOCOL_VERSION };
      if (parsed.gameId !== undefined) {
        if (!isNonEmptyString(parsed.gameId, 64)) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid gameId.' };
        }
        msg.gameId = parsed.gameId.trim();
      }
      if (parsed.hostToken !== undefined) {
        if (!isNonEmptyString(parsed.hostToken, 128)) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid hostToken.' };
        }
        msg.hostToken = parsed.hostToken;
      }
      return { ok: true, value: msg };
    }

    case 'join': {
      if (typeof parsed.code !== 'string') {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Room code is required.' };
      }
      const code = normalizeRoomCode(parsed.code);
      if (code.length === 0 || code.length > 16) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid room code format.' };
      }
      const msg: ClientMessage = { type: 'join', protocolVersion: PROTOCOL_VERSION, code };
      if (parsed.playerName !== undefined) {
        if (typeof parsed.playerName !== 'string' || parsed.playerName.length > 40) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid playerName.' };
        }
        msg.playerName = sanitizePlayerName(parsed.playerName);
      }
      return { ok: true, value: msg };
    }

    case 'resume': {
      if (typeof parsed.code !== 'string' || !isNonEmptyString(parsed.reconnectToken, 128)) {
        return {
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'Room code and reconnectToken are required.',
        };
      }
      return {
        ok: true,
        value: {
          type: 'resume',
          protocolVersion: PROTOCOL_VERSION,
          code: normalizeRoomCode(parsed.code),
          reconnectToken: parsed.reconnectToken,
        },
      };
    }

    case 'ready': {
      if (typeof parsed.ready !== 'boolean') {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'ready must be boolean.' };
      }
      return {
        ok: true,
        value: { type: 'ready', protocolVersion: PROTOCOL_VERSION, ready: parsed.ready },
      };
    }

    case 'select_game': {
      if (!isNonEmptyString(parsed.gameId, 64)) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid gameId.' };
      }
      return {
        ok: true,
        value: {
          type: 'select_game',
          protocolVersion: PROTOCOL_VERSION,
          gameId: parsed.gameId.trim(),
        },
      };
    }

    case 'start': {
      const msg: ClientMessage = { type: 'start', protocolVersion: PROTOCOL_VERSION };
      if (parsed.gameId !== undefined) {
        if (!isNonEmptyString(parsed.gameId, 64)) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid gameId.' };
        }
        msg.gameId = parsed.gameId.trim();
      }
      return { ok: true, value: msg };
    }

    case 'end_round': {
      const summary = parsed.summary;
      if (
        !isPlainObject(summary) ||
        !isNonEmptyString(summary.gameId, 64) ||
        !isNonEmptyString(summary.roundId, 64) ||
        typeof summary.tie !== 'boolean' ||
        !Array.isArray(summary.standings) ||
        summary.standings.length > MAX_SEATS
      ) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid round results summary.' };
      }
      const standings = [];
      for (const entry of summary.standings) {
        if (
          !isPlainObject(entry) ||
          !isFiniteNumber(entry.seat) ||
          !Number.isInteger(entry.seat) ||
          entry.seat < MIN_SEAT ||
          entry.seat > MAX_SEATS ||
          !isNonEmptyString(entry.playerName, 40) ||
          !isFiniteNumber(entry.score) ||
          !isFiniteNumber(entry.rank) ||
          !Number.isInteger(entry.rank) ||
          entry.rank < 1
        ) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid standing entry.' };
        }
        standings.push({
          seat: entry.seat,
          playerName: entry.playerName,
          score: entry.score,
          rank: entry.rank,
        });
      }
      return {
        ok: true,
        value: {
          type: 'end_round',
          protocolVersion: PROTOCOL_VERSION,
          summary: {
            gameId: summary.gameId,
            roundId: summary.roundId,
            standings,
            tie: summary.tie,
            ...(typeof summary.notes === 'string'
              ? { notes: summary.notes.slice(0, 200) }
              : {}),
          },
        },
      };
    }

    case 'rematch': {
      return { ok: true, value: { type: 'rematch', protocolVersion: PROTOCOL_VERSION } };
    }

    case 'return_lobby': {
      return { ok: true, value: { type: 'return_lobby', protocolVersion: PROTOCOL_VERSION } };
    }

    case 'input': {
      if (!isNonEmptyString(parsed.roundId, 64)) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid roundId.' };
      }
      if (!isFiniteNumber(parsed.seq) || !Number.isInteger(parsed.seq) || parsed.seq < 0) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid sequence number.' };
      }
      if (typeof parsed.action !== 'string' || !ACTION_SET.has(parsed.action)) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Unsupported action name.' };
      }
      if (typeof parsed.phase !== 'string' || !PHASE_SET.has(parsed.phase)) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Unsupported input phase.' };
      }
      if (!isFiniteNumber(parsed.value) || parsed.value < -1 || parsed.value > 1) {
        return {
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'Input value must be a finite number in [-1, 1].',
        };
      }
      if (!isFiniteNumber(parsed.clientTs) || parsed.clientTs < 0) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid clientTs.' };
      }
      return {
        ok: true,
        value: {
          type: 'input',
          protocolVersion: PROTOCOL_VERSION,
          roundId: parsed.roundId,
          seq: parsed.seq,
          action: parsed.action as ActionName,
          phase: parsed.phase as InputPhase,
          value: parsed.value,
          clientTs: parsed.clientTs,
        },
      };
    }

    case 'pause': {
      if (typeof parsed.paused !== 'boolean') {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'paused must be boolean.' };
      }
      return {
        ok: true,
        value: { type: 'pause', protocolVersion: PROTOCOL_VERSION, paused: parsed.paused },
      };
    }

    case 'leave': {
      return { ok: true, value: { type: 'leave', protocolVersion: PROTOCOL_VERSION } };
    }

    case 'feedback': {
      if (!isPlainObject(parsed.state)) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'feedback.state must be an object.' };
      }
      const msg: ClientMessage = {
        type: 'feedback',
        protocolVersion: PROTOCOL_VERSION,
        state: parsed.state,
      };
      if (parsed.seat !== undefined) {
        if (
          !isFiniteNumber(parsed.seat) ||
          !Number.isInteger(parsed.seat) ||
          parsed.seat < MIN_SEAT ||
          parsed.seat > MAX_SEATS
        ) {
          return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid target seat.' };
        }
        msg.seat = parsed.seat;
      }
      return { ok: true, value: msg };
    }

    case 'ping': {
      if (!isFiniteNumber(parsed.clientTs) || parsed.clientTs < 0) {
        return { ok: false, code: 'INVALID_PAYLOAD', message: 'Invalid clientTs.' };
      }
      return {
        ok: true,
        value: { type: 'ping', protocolVersion: PROTOCOL_VERSION, clientTs: parsed.clientTs },
      };
    }

    default:
      return { ok: false, code: 'INVALID_PAYLOAD', message: `Unknown message type: ${type}` };
  }
}

export function parseServerMessage(raw: string): ParseResult<ServerMessage> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Malformed server JSON.' };
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Malformed server message.' };
  }
  if (parsed.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'VERSION_MISMATCH',
      message: `Protocol mismatch (expected v${PROTOCOL_VERSION}). Please reload.`,
    };
  }
  return { ok: true, value: parsed as ServerMessage };
}
