import crypto from 'node:crypto';
import {
  CONTROLLER_GRACE_MS,
  type ClientMessage,
  type ControlLayout,
  HOST_GRACE_MS,
  LOBBY_PING_LAYOUT,
  MAX_SEATS,
  POCKET_LANES_LAYOUT,
  PROTOCOL_VERSION,
  type PlayerSeatInfo,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type RoomStatus,
  type RosterSnapshot,
  type ServerMessage,
  normalizeRoomCode,
  parseClientMessage,
  sanitizePlayerName,
} from '@motion-arcade/protocol';

export interface TransportSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface PlayerRecord {
  seat: number;
  playerName: string;
  reconnectToken: string;
  connected: boolean;
  ready: boolean;
  socket: TransportSocket | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface RoomRecord {
  code: string;
  hostToken: string;
  hostSocket: TransportSocket | null;
  hostConnected: boolean;
  hostGraceTimer: ReturnType<typeof setTimeout> | null;
  countdownTimer: ReturnType<typeof setTimeout> | null;
  status: RoomStatus;
  selectedGameId: string;
  roundId: string;
  roundCounter: number;
  currentSeed: number;
  maxSeats: number;
  players: Map<number, PlayerRecord>;
}

type SocketSession =
  | { role: 'host'; code: string }
  | { role: 'controller'; code: string; seat: number };

interface RateWindow {
  timestamps: number[];
}

export interface RoomStoreOptions {
  hostGraceMs?: number;
  controllerGraceMs?: number;
  countdownStepMs?: number;
  maxRooms?: number;
  maxFailedCodeAttempts?: number;
  failedCodeWindowMs?: number;
  maxInputsPerSecond?: number;
  now?: () => number;
}

const DEFAULT_GAME_ID = 'pocket-lanes';

function generateRoomCode(existing: Set<string>): string {
  for (let attempt = 0; attempt < 256; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      const byte = bytes[i] ?? 0;
      code += ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length];
    }
    if (!existing.has(code)) {
      return code;
    }
  }
  throw new Error('Failed to allocate unique room code.');
}

function generateSecretToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

function tokensMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export class RoomStore {
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly sessions = new Map<TransportSocket, SocketSession>();
  private readonly socketIps = new Map<TransportSocket, string>();
  private readonly failedCodeAttempts = new Map<string, RateWindow>();
  private readonly inputRateWindows = new Map<TransportSocket, RateWindow>();

  private readonly hostGraceMs: number;
  private readonly controllerGraceMs: number;
  private readonly countdownStepMs: number;
  private readonly maxRooms: number;
  private readonly maxFailedCodeAttempts: number;
  private readonly failedCodeWindowMs: number;
  private readonly maxInputsPerSecond: number;
  private readonly now: () => number;

  constructor(options: RoomStoreOptions = {}) {
    this.hostGraceMs = options.hostGraceMs ?? HOST_GRACE_MS;
    this.controllerGraceMs = options.controllerGraceMs ?? CONTROLLER_GRACE_MS;
    this.countdownStepMs = options.countdownStepMs ?? 1000;
    this.maxRooms = options.maxRooms ?? 200;
    this.maxFailedCodeAttempts = options.maxFailedCodeAttempts ?? 10;
    this.failedCodeWindowMs = options.failedCodeWindowMs ?? 60_000;
    this.maxInputsPerSecond = options.maxInputsPerSecond ?? 90;
    this.now = options.now ?? (() => Date.now());
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  registerConnection(socket: TransportSocket, clientIp = 'unknown'): void {
    this.socketIps.set(socket, clientIp);
  }

  handleRawMessage(socket: TransportSocket, raw: string): void {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.sendError(socket, parsed.code, parsed.message, parsed.code === 'VERSION_MISMATCH');
      return;
    }
    this.handleMessage(socket, parsed.value);
  }

  handleMessage(socket: TransportSocket, msg: ClientMessage): void {
    switch (msg.type) {
      case 'create':
        this.onCreate(socket, msg);
        return;
      case 'join':
        this.onJoin(socket, msg);
        return;
      case 'resume':
        this.onResume(socket, msg);
        return;
      case 'ready':
        this.onReady(socket, msg);
        return;
      case 'select_game':
        this.onSelectGame(socket, msg);
        return;
      case 'start':
        this.onStart(socket, msg);
        return;
      case 'end_round':
        this.onEndRound(socket, msg);
        return;
      case 'rematch':
        this.onRematch(socket);
        return;
      case 'return_lobby':
        this.onReturnLobby(socket);
        return;
      case 'input':
        this.onInput(socket, msg);
        return;
      case 'pause':
        this.onPause(socket, msg);
        return;
      case 'leave':
        this.onLeave(socket);
        return;
      case 'feedback':
        this.onFeedback(socket, msg);
        return;
      case 'ping':
        this.send(socket, {
          type: 'pong',
          protocolVersion: PROTOCOL_VERSION,
          clientTs: msg.clientTs,
          serverTs: this.now(),
        });
        return;
    }
  }

  handleDisconnect(socket: TransportSocket): void {
    this.socketIps.delete(socket);
    this.inputRateWindows.delete(socket);

    const session = this.sessions.get(socket);
    if (!session) {
      return;
    }
    this.sessions.delete(socket);

    const room = this.rooms.get(session.code);
    if (!room) {
      return;
    }

    if (session.role === 'host') {
      if (room.hostSocket !== socket) {
        return;
      }
      room.hostSocket = null;
      room.hostConnected = false;
      this.clearCountdownTimer(room);
      this.broadcastRoster(room);

      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
      }
      room.hostGraceTimer = setTimeout(() => {
        this.expireRoom(room.code, 'Host did not reconnect in time.');
      }, this.hostGraceMs);
      return;
    }

    const player = room.players.get(session.seat);
    if (!player || player.socket !== socket) {
      return;
    }
    player.socket = null;
    player.connected = false;
    this.broadcastRoster(room);

    if (player.graceTimer) {
      clearTimeout(player.graceTimer);
    }
    player.graceTimer = setTimeout(() => {
      const currentRoom = this.rooms.get(room.code);
      if (!currentRoom) {
        return;
      }
      const currentPlayer = currentRoom.players.get(player.seat);
      if (!currentPlayer || currentPlayer.connected) {
        return;
      }
      currentRoom.players.delete(player.seat);
      this.broadcastRoster(currentRoom);
    }, this.controllerGraceMs);
  }

  dispose(): void {
    for (const room of this.rooms.values()) {
      this.clearCountdownTimer(room);
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
      }
      for (const player of room.players.values()) {
        if (player.graceTimer) {
          clearTimeout(player.graceTimer);
        }
      }
    }
    this.rooms.clear();
    this.sessions.clear();
    this.socketIps.clear();
    this.failedCodeAttempts.clear();
    this.inputRateWindows.clear();
  }

  private clearCountdownTimer(room: RoomRecord): void {
    if (room.countdownTimer) {
      clearTimeout(room.countdownTimer);
      room.countdownTimer = null;
    }
  }

  private onCreate(
    socket: TransportSocket,
    msg: Extract<ClientMessage, { type: 'create' }>,
  ): void {
    const existingSession = this.sessions.get(socket);
    if (existingSession) {
      this.sendError(socket, 'UNAUTHORIZED', 'Socket is already bound to a room session.');
      return;
    }

    if (msg.hostToken) {
      for (const room of this.rooms.values()) {
        if (tokensMatch(room.hostToken, msg.hostToken)) {
          if (room.hostGraceTimer) {
            clearTimeout(room.hostGraceTimer);
            room.hostGraceTimer = null;
          }
          if (room.hostSocket && room.hostSocket !== socket) {
            const oldHost = room.hostSocket;
            this.sessions.delete(oldHost);
            this.sendError(oldHost, 'SESSION_REPLACED', 'Host session resumed elsewhere.', true);
            oldHost.close(4001, 'Session replaced');
          }
          room.hostSocket = socket;
          room.hostConnected = true;
          this.clearCountdownTimer(room);
          if (room.status !== 'lobby') {
            room.status = 'lobby';
            room.roundCounter += 1;
            room.roundId = `lobby-${room.roundCounter}`;
            for (const p of room.players.values()) {
              p.ready = false;
            }
          }
          this.sessions.set(socket, { role: 'host', code: room.code });
          this.send(socket, {
            type: 'created',
            protocolVersion: PROTOCOL_VERSION,
            code: room.code,
            hostToken: room.hostToken,
            hostGraceMs: this.hostGraceMs,
            roster: this.toRoster(room),
          });
          this.broadcastRoster(room);
          this.broadcastLayout(room);
          return;
        }
      }
    }

    if (this.rooms.size >= this.maxRooms) {
      this.sendError(
        socket,
        'RATE_LIMITED',
        'Active room limit reached on this server. Try again shortly.',
      );
      return;
    }

    const code = generateRoomCode(new Set(this.rooms.keys()));
    const hostToken = generateSecretToken();
    const room: RoomRecord = {
      code,
      hostToken,
      hostSocket: socket,
      hostConnected: true,
      hostGraceTimer: null,
      countdownTimer: null,
      status: 'lobby',
      selectedGameId: msg.gameId ?? DEFAULT_GAME_ID,
      roundId: 'lobby-1',
      roundCounter: 1,
      currentSeed: 1,
      maxSeats: MAX_SEATS,
      players: new Map(),
    };
    this.rooms.set(code, room);
    this.sessions.set(socket, { role: 'host', code });

    this.send(socket, {
      type: 'created',
      protocolVersion: PROTOCOL_VERSION,
      code,
      hostToken,
      hostGraceMs: this.hostGraceMs,
      roster: this.toRoster(room),
    });
  }

  private onJoin(socket: TransportSocket, msg: Extract<ClientMessage, { type: 'join' }>): void {
    if (this.sessions.has(socket)) {
      this.sendError(socket, 'UNAUTHORIZED', 'Already joined a room on this connection.');
      return;
    }

    if (this.isCodeGuessRateLimited(socket)) {
      this.sendError(
        socket,
        'RATE_LIMITED',
        'Too many failed room code attempts. Please wait a moment.',
      );
      return;
    }

    const code = normalizeRoomCode(msg.code);
    const room = this.rooms.get(code);
    if (!room) {
      this.recordFailedCodeAttempt(socket);
      this.sendError(socket, 'ROOM_NOT_FOUND', `Room "${code}" was not found.`);
      return;
    }

    if (room.status !== 'lobby') {
      this.sendError(
        socket,
        'ROUND_IN_PROGRESS',
        'A round is currently in progress. Wait until the room returns to the lobby.',
      );
      return;
    }

    let openSeat: number | null = null;
    for (let seat = 1; seat <= room.maxSeats; seat++) {
      if (!room.players.has(seat)) {
        openSeat = seat;
        break;
      }
    }

    if (openSeat === null) {
      this.sendError(
        socket,
        'ROOM_FULL',
        `Room "${code}" is full (${room.maxSeats}/${room.maxSeats} seats taken).`,
      );
      return;
    }

    const reconnectToken = generateSecretToken();
    const playerName = sanitizePlayerName(msg.playerName, openSeat);
    const player: PlayerRecord = {
      seat: openSeat,
      playerName,
      reconnectToken,
      connected: true,
      ready: false,
      socket,
      graceTimer: null,
    };

    room.players.set(openSeat, player);
    this.sessions.set(socket, { role: 'controller', code, seat: openSeat });

    const roster = this.toRoster(room);
    const layout = this.getCurrentLayout(room);
    this.send(socket, {
      type: 'joined',
      protocolVersion: PROTOCOL_VERSION,
      role: 'controller',
      code,
      seat: openSeat,
      playerName,
      reconnectToken,
      roster,
      layout,
    });
    this.broadcastRoster(room);
  }

  private onResume(
    socket: TransportSocket,
    msg: Extract<ClientMessage, { type: 'resume' }>,
  ): void {
    if (this.sessions.has(socket)) {
      this.sendError(socket, 'UNAUTHORIZED', 'Socket is already bound to a room session.');
      return;
    }

    if (this.isCodeGuessRateLimited(socket)) {
      this.sendError(
        socket,
        'RATE_LIMITED',
        'Too many failed resume attempts. Please wait a moment.',
      );
      return;
    }

    const code = normalizeRoomCode(msg.code);
    const room = this.rooms.get(code);
    if (!room) {
      this.recordFailedCodeAttempt(socket);
      this.sendError(socket, 'ROOM_NOT_FOUND', `Room "${code}" no longer exists.`, true);
      return;
    }

    let matched: PlayerRecord | null = null;
    for (const candidate of room.players.values()) {
      if (tokensMatch(candidate.reconnectToken, msg.reconnectToken)) {
        matched = candidate;
        break;
      }
    }

    if (!matched) {
      this.recordFailedCodeAttempt(socket);
      this.sendError(
        socket,
        'INVALID_TOKEN',
        'Reconnect token is invalid or expired for this room.',
        true,
      );
      return;
    }

    if (matched.graceTimer) {
      clearTimeout(matched.graceTimer);
      matched.graceTimer = null;
    }

    if (matched.socket && matched.socket !== socket) {
      const oldSocket = matched.socket;
      this.sessions.delete(oldSocket);
      this.sendError(
        oldSocket,
        'SESSION_REPLACED',
        'Seat resumed from another tab or window.',
        true,
      );
      oldSocket.close(4001, 'Session replaced');
    }

    matched.socket = socket;
    matched.connected = true;
    this.sessions.set(socket, { role: 'controller', code, seat: matched.seat });

    const roster = this.toRoster(room);
    const layout = this.getCurrentLayout(room);
    this.send(socket, {
      type: 'joined',
      protocolVersion: PROTOCOL_VERSION,
      role: 'controller',
      code,
      seat: matched.seat,
      playerName: matched.playerName,
      reconnectToken: matched.reconnectToken,
      roster,
      layout,
    });
    if (room.status === 'playing') {
      this.send(socket, {
        type: 'round_started',
        protocolVersion: PROTOCOL_VERSION,
        gameId: room.selectedGameId,
        roundId: room.roundId,
        seed: room.currentSeed,
        layout,
        players: roster.players,
      });
    }
    this.broadcastRoster(room);
  }

  private onReady(socket: TransportSocket, msg: Extract<ClientMessage, { type: 'ready' }>): void {
    const ctx = this.requireController(socket);
    if (!ctx) return;

    const player = ctx.room.players.get(ctx.seat);
    if (!player) return;

    player.ready = msg.ready;
    this.broadcastRoster(ctx.room);
  }

  private onSelectGame(
    socket: TransportSocket,
    msg: Extract<ClientMessage, { type: 'select_game' }>,
  ): void {
    const room = this.requireHost(socket);
    if (!room) return;
    if (room.status !== 'lobby') {
      this.sendError(socket, 'ROUND_IN_PROGRESS', 'Return to lobby before switching games.');
      return;
    }
    room.selectedGameId = msg.gameId;
    this.broadcastRoster(room);
  }

  private onStart(socket: TransportSocket, msg: Extract<ClientMessage, { type: 'start' }>): void {
    const room = this.requireHost(socket);
    if (!room) return;

    if (room.status !== 'lobby' && room.status !== 'results') {
      this.sendError(socket, 'ROUND_IN_PROGRESS', 'A round or countdown is already active.');
      return;
    }
    if (room.players.size < 1) {
      this.sendError(socket, 'INVALID_PAYLOAD', 'At least one phone must join before starting.');
      return;
    }

    if (msg.gameId) {
      room.selectedGameId = msg.gameId;
    }
    this.beginCountdown(room);
  }

  private onEndRound(
    socket: TransportSocket,
    msg: Extract<ClientMessage, { type: 'end_round' }>,
  ): void {
    const room = this.requireHost(socket);
    if (!room) return;

    this.clearCountdownTimer(room);
    room.status = 'results';
    this.broadcastRoster(room);
    this.broadcastToRoom(room, {
      type: 'results',
      protocolVersion: PROTOCOL_VERSION,
      roundId: msg.summary.roundId,
      summary: msg.summary,
    });
  }

  private onRematch(socket: TransportSocket): void {
    const room = this.requireHost(socket);
    if (!room) return;
    if (room.players.size < 1) {
      this.sendError(socket, 'INVALID_PAYLOAD', 'At least one phone must be in the room.');
      return;
    }
    this.beginCountdown(room);
  }

  private onReturnLobby(socket: TransportSocket): void {
    const room = this.requireHost(socket);
    if (!room) return;

    this.clearCountdownTimer(room);
    room.status = 'lobby';
    room.roundCounter += 1;
    room.roundId = `lobby-${room.roundCounter}`;
    for (const p of room.players.values()) {
      p.ready = false;
    }
    this.broadcastRoster(room);
    this.broadcastLayout(room);
  }

  private beginCountdown(room: RoomRecord): void {
    this.clearCountdownTimer(room);
    room.status = 'countdown';
    room.roundCounter += 1;
    room.roundId = `round-${room.roundCounter}`;
    room.currentSeed = crypto.randomInt(1, 2_147_483_647);

    this.broadcastRoster(room);
    this.broadcastLayout(room);

    const startRoundId = room.roundId;
    let remaining = 3;
    this.broadcastToRoom(room, {
      type: 'countdown',
      protocolVersion: PROTOCOL_VERSION,
      seconds: remaining,
      roundId: startRoundId,
    });

    const stepCountdown = () => {
      const currentRoom = this.rooms.get(room.code);
      if (
        !currentRoom ||
        currentRoom.status !== 'countdown' ||
        currentRoom.roundId !== startRoundId ||
        !currentRoom.hostConnected
      ) {
        return;
      }

      remaining -= 1;
      if (remaining > 0) {
        this.broadcastToRoom(currentRoom, {
          type: 'countdown',
          protocolVersion: PROTOCOL_VERSION,
          seconds: remaining,
          roundId: startRoundId,
        });
        currentRoom.countdownTimer = setTimeout(stepCountdown, this.countdownStepMs);
        return;
      }

      currentRoom.countdownTimer = null;
      currentRoom.status = 'playing';
      const roster = this.toRoster(currentRoom);
      this.broadcastRoster(currentRoom);
      this.broadcastToRoom(currentRoom, {
        type: 'round_started',
        protocolVersion: PROTOCOL_VERSION,
        gameId: currentRoom.selectedGameId,
        roundId: currentRoom.roundId,
        seed: currentRoom.currentSeed,
        layout: this.getCurrentLayout(currentRoom),
        players: roster.players,
      });
    };

    room.countdownTimer = setTimeout(stepCountdown, this.countdownStepMs);
  }

  private onInput(socket: TransportSocket, msg: Extract<ClientMessage, { type: 'input' }>): void {
    const ctx = this.requireController(socket);
    if (!ctx) return;

    if (this.isInputRateLimited(socket)) {
      return;
    }

    if (!ctx.room.hostSocket || !ctx.room.hostConnected) {
      return;
    }

    this.send(ctx.room.hostSocket, {
      type: 'host_input',
      protocolVersion: PROTOCOL_VERSION,
      seat: ctx.seat,
      input: {
        roundId: msg.roundId,
        seq: msg.seq,
        action: msg.action,
        phase: msg.phase,
        value: msg.value,
        clientTs: msg.clientTs,
      },
    });
  }

  private onPause(socket: TransportSocket, _msg: Extract<ClientMessage, { type: 'pause' }>): void {
    const room = this.requireHost(socket);
    if (!room) return;
    this.broadcastRoster(room);
  }

  private onFeedback(
    socket: TransportSocket,
    msg: Extract<ClientMessage, { type: 'feedback' }>,
  ): void {
    const room = this.requireHost(socket);
    if (!room) return;

    const payload: ServerMessage = {
      type: 'feedback',
      protocolVersion: PROTOCOL_VERSION,
      ...(msg.seat !== undefined ? { seat: msg.seat } : {}),
      state: msg.state,
    };

    if (msg.seat !== undefined) {
      const target = room.players.get(msg.seat);
      if (target?.socket && target.connected) {
        this.send(target.socket, payload);
      }
      return;
    }

    for (const player of room.players.values()) {
      if (player.socket && player.connected) {
        this.send(player.socket, payload);
      }
    }
  }

  private onLeave(socket: TransportSocket): void {
    const session = this.sessions.get(socket);
    if (!session) return;
    this.sessions.delete(socket);

    const room = this.rooms.get(session.code);
    if (!room) return;

    if (session.role === 'host') {
      this.expireRoom(room.code, 'Host closed the room.');
      return;
    }

    const player = room.players.get(session.seat);
    if (player?.graceTimer) {
      clearTimeout(player.graceTimer);
    }
    room.players.delete(session.seat);
    this.broadcastRoster(room);
  }

  private expireRoom(code: string, reason: string): void {
    const room = this.rooms.get(code);
    if (!room) return;

    this.clearCountdownTimer(room);
    if (room.hostGraceTimer) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }

    for (const player of room.players.values()) {
      if (player.graceTimer) {
        clearTimeout(player.graceTimer);
        player.graceTimer = null;
      }
      if (player.socket) {
        this.sessions.delete(player.socket);
        this.sendError(player.socket, 'ROOM_EXPIRED', reason, true);
      }
    }

    if (room.hostSocket) {
      this.sessions.delete(room.hostSocket);
    }

    this.rooms.delete(code);
  }

  private requireHost(socket: TransportSocket): RoomRecord | null {
    const session = this.sessions.get(socket);
    if (!session || session.role !== 'host') {
      this.sendError(socket, 'UNAUTHORIZED', 'Only the host can perform this action.');
      return null;
    }
    const room = this.rooms.get(session.code);
    if (!room) {
      this.sendError(socket, 'ROOM_EXPIRED', 'Room does not exist.', true);
      return null;
    }
    return room;
  }

  private requireController(
    socket: TransportSocket,
  ): { room: RoomRecord; seat: number } | null {
    const session = this.sessions.get(socket);
    if (!session || session.role !== 'controller') {
      this.sendError(socket, 'UNAUTHORIZED', 'Controller session required.');
      return null;
    }
    const room = this.rooms.get(session.code);
    if (!room) {
      this.sendError(socket, 'ROOM_EXPIRED', 'Room expired.', true);
      return null;
    }
    return { room, seat: session.seat };
  }

  private getCurrentLayout(room: RoomRecord): ControlLayout {
    if (room.status === 'lobby') {
      return LOBBY_PING_LAYOUT;
    }
    return POCKET_LANES_LAYOUT;
  }

  private toRoster(room: RoomRecord): RosterSnapshot {
    const players: PlayerSeatInfo[] = Array.from(room.players.values())
      .sort((a, b) => a.seat - b.seat)
      .map((p) => ({
        seat: p.seat,
        playerName: p.playerName,
        connected: p.connected,
        ready: p.ready,
      }));

    return {
      code: room.code,
      hostConnected: room.hostConnected,
      status: room.status,
      selectedGameId: room.selectedGameId,
      roundId: room.roundId,
      maxSeats: room.maxSeats,
      players,
    };
  }

  private broadcastRoster(room: RoomRecord): void {
    this.broadcastToRoom(room, {
      type: 'roster',
      protocolVersion: PROTOCOL_VERSION,
      roster: this.toRoster(room),
    });
  }

  private broadcastLayout(room: RoomRecord): void {
    this.broadcastToRoom(room, {
      type: 'layout',
      protocolVersion: PROTOCOL_VERSION,
      gameId: room.selectedGameId,
      layout: this.getCurrentLayout(room),
    });
  }

  private broadcastToRoom(room: RoomRecord, msg: ServerMessage): void {
    if (room.hostSocket && room.hostConnected) {
      this.send(room.hostSocket, msg);
    }
    for (const player of room.players.values()) {
      if (player.socket && player.connected) {
        this.send(player.socket, msg);
      }
    }
  }

  private sendError(
    socket: TransportSocket,
    code: Extract<ServerMessage, { type: 'error' }>['code'],
    message: string,
    fatal = false,
  ): void {
    this.send(socket, {
      type: 'error',
      protocolVersion: PROTOCOL_VERSION,
      code,
      message,
      ...(fatal ? { fatal: true } : {}),
    });
  }

  private send(socket: TransportSocket, msg: ServerMessage): void {
    socket.send(JSON.stringify(msg));
  }

  private isCodeGuessRateLimited(socket: TransportSocket): boolean {
    const key = this.socketIps.get(socket) ?? 'unknown';
    const window = this.failedCodeAttempts.get(key);
    if (!window) return false;
    const cutoff = this.now() - this.failedCodeWindowMs;
    window.timestamps = window.timestamps.filter((ts) => ts >= cutoff);
    return window.timestamps.length >= this.maxFailedCodeAttempts;
  }

  private recordFailedCodeAttempt(socket: TransportSocket): void {
    const key = this.socketIps.get(socket) ?? 'unknown';
    const now = this.now();
    const cutoff = now - this.failedCodeWindowMs;
    const window = this.failedCodeAttempts.get(key) ?? { timestamps: [] };
    window.timestamps = window.timestamps.filter((ts) => ts >= cutoff);
    window.timestamps.push(now);
    this.failedCodeAttempts.set(key, window);
  }

  private isInputRateLimited(socket: TransportSocket): boolean {
    const now = this.now();
    const cutoff = now - 1000;
    const window = this.inputRateWindows.get(socket) ?? { timestamps: [] };
    window.timestamps = window.timestamps.filter((ts) => ts >= cutoff);
    if (window.timestamps.length >= this.maxInputsPerSecond) {
      this.inputRateWindows.set(socket, window);
      return true;
    }
    window.timestamps.push(now);
    this.inputRateWindows.set(socket, window);
    return false;
  }
}
