import { describe, expect, it } from 'vitest';
import {
  MAX_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  isValidRoomCode,
  normalizeRoomCode,
  parseClientMessage,
} from './index.js';

describe('protocol validation', () => {
  it('accepts valid create and input messages', () => {
    const createRes = parseClientMessage(
      JSON.stringify({ type: 'create', protocolVersion: PROTOCOL_VERSION }),
    );
    expect(createRes.ok).toBe(true);

    const inputRes = parseClientMessage(
      JSON.stringify({
        type: 'input',
        protocolVersion: PROTOCOL_VERSION,
        roundId: 'lobby-1',
        seq: 1,
        action: 'ping_seat',
        phase: 'press',
        value: 1,
        clientTs: 123.45,
      }),
    );
    expect(inputRes.ok).toBe(true);
  });

  it('rejects incompatible protocol versions with VERSION_MISMATCH', () => {
    const res = parseClientMessage(
      JSON.stringify({ type: 'join', protocolVersion: 99, code: 'ABCD' }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('VERSION_MISMATCH');
    }
  });

  it('rejects out-of-range or non-finite input values', () => {
    const tooHigh = parseClientMessage(
      JSON.stringify({
        type: 'input',
        protocolVersion: PROTOCOL_VERSION,
        roundId: 'r1',
        seq: 1,
        action: 'steer',
        phase: 'value',
        value: 1.5,
        clientTs: 10,
      }),
    );
    expect(tooHigh.ok).toBe(false);

    const nanSerialized = parseClientMessage(
      JSON.stringify({
        type: 'input',
        protocolVersion: PROTOCOL_VERSION,
        roundId: 'r1',
        seq: 1,
        action: 'steer',
        phase: 'value',
        value: null,
        clientTs: 10,
      }),
    );
    expect(nanSerialized.ok).toBe(false);
  });

  it('rejects payloads larger than MAX_PAYLOAD_BYTES', () => {
    const huge = JSON.stringify({
      type: 'join',
      protocolVersion: PROTOCOL_VERSION,
      code: 'ABCD',
      playerName: 'A'.repeat(MAX_PAYLOAD_BYTES),
    });
    const res = parseClientMessage(huge);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('PAYLOAD_TOO_LARGE');
    }
  });

  it('normalizes and validates room codes', () => {
    expect(normalizeRoomCode(' ab29 ')).toBe('AB29');
    expect(isValidRoomCode('AB29')).toBe(true);
    expect(isValidRoomCode('O1IL')).toBe(false);
    expect(isValidRoomCode('ABC')).toBe(false);
  });
});
