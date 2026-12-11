import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type ServerMessage } from '@motion-arcade/protocol';
import { RoomStore, type TransportSocket } from './roomStore.js';
import { isLocalhostHostname, normalizeHttpOrigin } from './server.js';

class MockSocket implements TransportSocket {
  readonly messages: ServerMessage[] = [];
  closed = false;
  closeCode: number | undefined;

  send(data: string): void {
    this.messages.push(JSON.parse(data) as ServerMessage);
  }

  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  lastOfType<T extends ServerMessage['type']>(
    type: T,
  ): Extract<ServerMessage, { type: T }> | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m?.type === type) {
        return m as Extract<ServerMessage, { type: T }>;
      }
    }
    return undefined;
  }
}

describe('RoomStore unit tests', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces seat ownership, host-only start/feedback, resume, duplicate reconnect, and 4-seat cap', () => {
    const store = new RoomStore();
    const host = new MockSocket();
    store.registerConnection(host, '10.0.0.1');
    store.handleMessage(host, { type: 'create', protocolVersion: PROTOCOL_VERSION });

    const created = host.lastOfType('created')!;
    expect(created.code).toHaveLength(4);

    // Join 2 players
    const p1 = new MockSocket();
    store.registerConnection(p1, '10.0.0.2');
    store.handleMessage(p1, {
      type: 'join',
      protocolVersion: PROTOCOL_VERSION,
      code: created.code,
      playerName: 'Player One',
    });
    const j1 = p1.lastOfType('joined')!;
    expect(j1.seat).toBe(1);

    const p2 = new MockSocket();
    store.registerConnection(p2, '10.0.0.3');
    store.handleMessage(p2, {
      type: 'join',
      protocolVersion: PROTOCOL_VERSION,
      code: created.code,
      playerName: 'Player Two',
    });
    expect(p2.lastOfType('joined')?.seat).toBe(2);

    // Controller cannot start or send feedback
    store.handleMessage(p1, { type: 'start', protocolVersion: PROTOCOL_VERSION });
    expect(p1.lastOfType('error')?.code).toBe('UNAUTHORIZED');

    store.handleMessage(p1, {
      type: 'feedback',
      protocolVersion: PROTOCOL_VERSION,
      state: { lit: true },
    });
    expect(p1.lastOfType('error')?.code).toBe('UNAUTHORIZED');

    // Controller input routes to host with socket-bound seat
    store.handleMessage(p1, {
      type: 'input',
      protocolVersion: PROTOCOL_VERSION,
      roundId: 'lobby-1',
      seq: 1,
      action: 'ping_seat',
      phase: 'press',
      value: 1,
      clientTs: 100,
    });
    const hostInput = host.lastOfType('host_input')!;
    expect(hostInput.seat).toBe(1);
    expect(hostInput.input.action).toBe('ping_seat');

    // Host feedback reaches target seat
    store.handleMessage(host, {
      type: 'feedback',
      protocolVersion: PROTOCOL_VERSION,
      seat: 1,
      state: { lit: true, pressCount: 1 },
    });
    expect(p1.lastOfType('feedback')?.state).toEqual({ lit: true, pressCount: 1 });

    // Disconnect & resume keeps seat 1
    store.handleDisconnect(p1);
    const p1Resumed = new MockSocket();
    store.registerConnection(p1Resumed, '10.0.0.2');
    store.handleMessage(p1Resumed, {
      type: 'resume',
      protocolVersion: PROTOCOL_VERSION,
      code: created.code,
      reconnectToken: j1.reconnectToken,
    });
    expect(p1Resumed.lastOfType('joined')?.seat).toBe(1);

    // Duplicate reconnect replaces active socket without duplicating roster
    const p1Dup = new MockSocket();
    store.registerConnection(p1Dup, '10.0.0.2');
    store.handleMessage(p1Dup, {
      type: 'resume',
      protocolVersion: PROTOCOL_VERSION,
      code: created.code,
      reconnectToken: j1.reconnectToken,
    });
    expect(p1Resumed.closed).toBe(true);
    expect(p1Resumed.lastOfType('error')?.code).toBe('SESSION_REPLACED');
    expect(p1Dup.lastOfType('joined')?.roster.players.map((p) => p.seat)).toEqual([1, 2]);

    // Seats 3 & 4 fill room; 5th player rejected
    const p3 = new MockSocket();
    const p4 = new MockSocket();
    const p5 = new MockSocket();
    store.handleMessage(p3, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: created.code });
    store.handleMessage(p4, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: created.code });
    store.handleMessage(p5, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: created.code });
    expect(p3.lastOfType('joined')?.seat).toBe(3);
    expect(p4.lastOfType('joined')?.seat).toBe(4);
    expect(p5.lastOfType('error')?.code).toBe('ROOM_FULL');

    // Host starts countdown -> ticks 3 -> 2 -> 1 -> playing (round_started)
    vi.useFakeTimers();
    store.handleMessage(host, { type: 'start', protocolVersion: PROTOCOL_VERSION });
    expect(host.lastOfType('countdown')?.seconds).toBe(3);
    store.handleMessage(p5, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: created.code });
    expect(p5.lastOfType('error')?.code).toBe('ROUND_IN_PROGRESS');

    vi.advanceTimersByTime(1000);
    expect(host.lastOfType('countdown')?.seconds).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(host.lastOfType('countdown')?.seconds).toBe(1);
    vi.advanceTimersByTime(1000);

    const started = host.lastOfType('round_started');
    expect(started?.gameId).toBe('pocket-lanes');
    expect(p1Dup.lastOfType('round_started')?.roundId).toBe(started?.roundId);

    // Host ends round -> results -> return_lobby
    store.handleMessage(host, {
      type: 'end_round',
      protocolVersion: PROTOCOL_VERSION,
      summary: {
        gameId: 'pocket-lanes',
        roundId: started!.roundId,
        standings: [{ seat: 1, playerName: 'Player One', score: 24, rank: 1 }],
        tie: false,
      },
    });
    expect(p1Dup.lastOfType('results')?.summary.standings[0]?.score).toBe(24);

    store.handleMessage(host, { type: 'return_lobby', protocolVersion: PROTOCOL_VERSION });
    expect(host.lastOfType('roster')?.roster.status).toBe('lobby');

    store.dispose();
  });

  it('rate limits failed room code guesses and restores host within grace period', () => {
    vi.useFakeTimers();
    const store = new RoomStore({ hostGraceMs: 5000, maxFailedCodeAttempts: 2 });

    const bad = new MockSocket();
    store.registerConnection(bad, '10.0.0.9');
    store.handleMessage(bad, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: 'ZZZZ' });
    expect(bad.lastOfType('error')?.code).toBe('ROOM_NOT_FOUND');
    store.handleMessage(bad, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: 'YYYY' });
    expect(bad.lastOfType('error')?.code).toBe('ROOM_NOT_FOUND');
    store.handleMessage(bad, { type: 'join', protocolVersion: PROTOCOL_VERSION, code: 'XXXX' });
    expect(bad.lastOfType('error')?.code).toBe('RATE_LIMITED');

    const host = new MockSocket();
    store.registerConnection(host, '10.0.0.1');
    store.handleMessage(host, { type: 'create', protocolVersion: PROTOCOL_VERSION });
    const created = host.lastOfType('created')!;
    store.handleMessage(host, { type: 'start', protocolVersion: PROTOCOL_VERSION });

    // Host reloads within 5s grace -> restores lobby with same code
    store.handleDisconnect(host);
    vi.advanceTimersByTime(2000);
    const hostReloaded = new MockSocket();
    store.registerConnection(hostReloaded, '10.0.0.1');
    store.handleMessage(hostReloaded, {
      type: 'create',
      protocolVersion: PROTOCOL_VERSION,
      hostToken: created.hostToken,
    });
    const restored = hostReloaded.lastOfType('created')!;
    expect(restored.code).toBe(created.code);
    expect(restored.roster.status).toBe('lobby');

    // Host leaves and misses grace -> room expires
    store.handleDisconnect(hostReloaded);
    vi.advanceTimersByTime(5001);
    expect(store.roomCount).toBe(0);
    store.dispose();
  });

  it('validates normalized origins and localhost hostnames', () => {
    expect(normalizeHttpOrigin('https://example.ngrok-free.app/')).toBe(
      'https://example.ngrok-free.app',
    );
    expect(normalizeHttpOrigin('javascript:alert(1)')).toBeNull();
    expect(isLocalhostHostname('localhost')).toBe(true);
    expect(isLocalhostHostname('127.0.0.1')).toBe(true);
    expect(isLocalhostHostname('192.168.1.42')).toBe(false);
  });
});
