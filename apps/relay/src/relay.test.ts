import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, type ServerMessage } from '@motion-arcade/protocol';
import { type NetworkInfoSnapshot, type RelayServerHandle, startRelayServer } from './server.js';

class TestWsClient {
  readonly ws: WebSocket;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: Array<(msg: ServerMessage) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as ServerMessage;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        this.queue.push(msg);
      }
    });
  }

  static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    return new TestWsClient(ws);
  }

  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }));
  }

  async nextMessage(timeoutMs = 2000): Promise<ServerMessage> {
    const queued = this.queue.shift();
    if (queued) {
      return queued;
    }
    return await new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for WebSocket message'));
      }, timeoutMs);
      const onMsg = (msg: ServerMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async waitForType<T extends ServerMessage['type']>(
    type: T,
    timeoutMs = 2000,
    predicate?: (msg: Extract<ServerMessage, { type: T }>) => boolean,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const msg = await this.nextMessage(remaining);
      if (msg.type === type) {
        const typed = msg as Extract<ServerMessage, { type: T }>;
        if (!predicate || predicate(typed)) {
          return typed;
        }
      }
    }
    throw new Error(`Timed out waiting for message type "${type}"`);
  }

  close(): void {
    this.ws.close();
  }
}

let activeServer: RelayServerHandle | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe('relay P1 pairing lifecycle', () => {
  it('assigns separate seats to two phones, routes host_input, preserves seat on resume, and enforces P1 edge cases', async () => {
    activeServer = await startRelayServer({ port: 0, hostGraceMs: 200, controllerGraceMs: 200 });
    const wsUrl = `ws://127.0.0.1:${activeServer.port}/ws`;

    const host = await TestWsClient.connect(wsUrl);
    host.send({ type: 'create' });
    const created = await host.waitForType('created');
    expect(created.code).toHaveLength(4);
    expect(created.hostToken.length).toBeGreaterThan(10);

    // Wrong code
    const badJoiner = await TestWsClient.connect(wsUrl);
    badJoiner.send({ type: 'join', code: 'ZZZZ' });
    const notFound = await badJoiner.waitForType('error');
    expect(notFound.code).toBe('ROOM_NOT_FOUND');

    // Phone 1 joins -> Seat 1
    const p1 = await TestWsClient.connect(wsUrl);
    p1.send({ type: 'join', code: created.code, playerName: 'Alice' });
    const j1 = await p1.waitForType('joined');
    expect(j1.seat).toBe(1);
    expect(j1.playerName).toBe('Alice');

    // Phone 2 joins -> Seat 2
    const p2 = await TestWsClient.connect(wsUrl);
    p2.send({ type: 'join', code: created.code, playerName: 'Bob' });
    const j2 = await p2.waitForType('joined');
    expect(j2.seat).toBe(2);

    // Phone 1 presses Light Up Seat -> host receives host_input for seat 1
    p1.send({
      type: 'input',
      roundId: 'lobby-1',
      seq: 1,
      action: 'ping_seat',
      phase: 'press',
      value: 1,
      clientTs: 10,
    });
    const hostInput = await host.waitForType('host_input');
    expect(hostInput.seat).toBe(1);
    expect(hostInput.input.action).toBe('ping_seat');
    expect(hostInput.input.phase).toBe('press');

    // Controller cannot start host game
    p1.send({ type: 'start' });
    const unauthStart = await p1.waitForType('error');
    expect(unauthStart.code).toBe('UNAUTHORIZED');

    // Phone 1 refreshes (disconnects and resumes with reconnectToken) -> keeps Seat 1
    p1.close();
    await new Promise((r) => setTimeout(r, 30));
    const p1Resumed = await TestWsClient.connect(wsUrl);
    p1Resumed.send({ type: 'resume', code: created.code, reconnectToken: j1.reconnectToken });
    const j1Resumed = await p1Resumed.waitForType('joined');
    expect(j1Resumed.seat).toBe(1);
    expect(j1Resumed.playerName).toBe('Alice');

    // Duplicate reconnect replaces old socket without duplicating roster seat
    const p1Duplicate = await TestWsClient.connect(wsUrl);
    p1Duplicate.send({ type: 'resume', code: created.code, reconnectToken: j1.reconnectToken });
    const replacedErr = await p1Resumed.waitForType('error');
    expect(replacedErr.code).toBe('SESSION_REPLACED');
    const j1Dup = await p1Duplicate.waitForType('joined');
    expect(j1Dup.seat).toBe(1);
    expect(j1Dup.roster.players.map((p) => p.seat)).toEqual([1, 2]);

    // Seats 3 and 4 fill the room, 5th player is rejected with ROOM_FULL
    const p3 = await TestWsClient.connect(wsUrl);
    p3.send({ type: 'join', code: created.code });
    expect((await p3.waitForType('joined')).seat).toBe(3);

    const p4 = await TestWsClient.connect(wsUrl);
    p4.send({ type: 'join', code: created.code });
    expect((await p4.waitForType('joined')).seat).toBe(4);

    const p5 = await TestWsClient.connect(wsUrl);
    p5.send({ type: 'join', code: created.code });
    const fullErr = await p5.waitForType('error');
    expect(fullErr.code).toBe('ROOM_FULL');

    // Cleanup
    host.close();
    badJoiner.close();
    p2.close();
    p1Duplicate.close();
    p3.close();
    p4.close();
    p5.close();
  });

  it('expires room after host grace period and serves /health, / and /controller', async () => {
    activeServer = await startRelayServer({ port: 0, hostGraceMs: 80 });
    const healthRes = await fetch(`http://127.0.0.1:${activeServer.port}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; rooms: number };
    expect(healthJson.ok).toBe(true);

    const hostHtmlRes = await fetch(`http://127.0.0.1:${activeServer.port}/`);
    expect(hostHtmlRes.status).toBe(200);
    expect(await hostHtmlRes.text()).toContain('Motion Arcade — Host');

    const ctrlHtmlRes = await fetch(`http://127.0.0.1:${activeServer.port}/controller?code=ABCD`);
    expect(ctrlHtmlRes.status).toBe(200);
    expect(await ctrlHtmlRes.text()).toContain('Motion Arcade — Controller');

    const wsUrl = `ws://127.0.0.1:${activeServer.port}/ws`;
    const host = await TestWsClient.connect(wsUrl);
    host.send({ type: 'create' });
    const created = await host.waitForType('created');

    const ctrl = await TestWsClient.connect(wsUrl);
    ctrl.send({ type: 'join', code: created.code });
    await ctrl.waitForType('joined');

    host.close();
    const expiredErr = await ctrl.waitForType('error');
    expect(expiredErr.code).toBe('ROOM_EXPIRED');
    expect(expiredErr.fatal).toBe(true);
    ctrl.close();
  });

  it('exposes /api/network-info with localhost detection, PUBLIC_ORIGIN, and trustProxy support', async () => {
    activeServer = await startRelayServer({
      port: 0,
      trustProxy: true,
      publicOrigin: 'https://arcade-tunnel.example/',
    });

    const directRes = await fetch(`http://127.0.0.1:${activeServer.port}/api/network-info`);
    expect(directRes.status).toBe(200);
    const directInfo = (await directRes.json()) as NetworkInfoSnapshot;
    expect(directInfo.isLocalhost).toBe(true);
    expect(directInfo.publicOrigin).toBe('https://arcade-tunnel.example');
    expect(Array.isArray(directInfo.lanOrigins)).toBe(true);

    await activeServer.close();
    activeServer = await startRelayServer({ port: 0, trustProxy: true });
    const proxiedRes = await fetch(`http://127.0.0.1:${activeServer.port}/api/network-info`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'motion.example.org',
      },
    });
    expect(proxiedRes.status).toBe(200);
    const proxiedInfo = (await proxiedRes.json()) as NetworkInfoSnapshot;
    expect(proxiedInfo.isHttps).toBe(true);
    expect(proxiedInfo.isLocalhost).toBe(false);
    expect(proxiedInfo.publicOrigin).toBe('https://motion.example.org');
  });

  it('completes countdown -> round_started -> end_round -> rematch -> return_lobby over live WebSockets', async () => {
    activeServer = await startRelayServer({ port: 0, countdownStepMs: 25 });
    const wsUrl = `ws://127.0.0.1:${activeServer.port}/ws`;

    const host = await TestWsClient.connect(wsUrl);
    host.send({ type: 'create' });
    const created = await host.waitForType('created');

    const phone = await TestWsClient.connect(wsUrl);
    phone.send({ type: 'join', code: created.code, playerName: 'Bowler' });
    await phone.waitForType('joined');

    host.send({ type: 'start', gameId: 'pocket-lanes' });
    const c3 = await host.waitForType('countdown');
    expect(c3.seconds).toBe(3);

    const startedHost = await host.waitForType('round_started');
    const startedPhone = await phone.waitForType('round_started');
    expect(startedHost.roundId).toBe(startedPhone.roundId);
    expect(startedPhone.layout.layoutId).toBe('pocket-lanes');

    host.send({
      type: 'end_round',
      summary: {
        gameId: 'pocket-lanes',
        roundId: startedHost.roundId,
        standings: [{ seat: 1, playerName: 'Bowler', score: 27, rank: 1 }],
        tie: false,
      },
    });
    const phoneResults = await phone.waitForType('results');
    expect(phoneResults.summary.standings[0]?.score).toBe(27);

    host.send({ type: 'rematch' });
    const rematchStarted = await host.waitForType('round_started');
    expect(rematchStarted.roundId).not.toBe(startedHost.roundId);

    host.send({ type: 'return_lobby' });
    const lobbyLayout = await phone.waitForType(
      'layout',
      2000,
      (m) => m.layout.layoutId === 'lobby-ping',
    );
    expect(lobbyLayout.layout.layoutId).toBe('lobby-ping');

    host.close();
    phone.close();
  });
});
