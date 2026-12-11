import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { FIXED_DT_MS, type GameModule, type SeatTickInput } from '@motion-arcade/game-core';
import {
  POCKET_LANES_MANIFEST,
  type PocketLanesState,
  createPocketLanesModule,
} from '@motion-arcade/pocket-lanes';
import {
  MAX_SEATS,
  PROTOCOL_VERSION,
  type PlayerSeatInfo,
  type ResultsSummary,
  type RosterSnapshot,
  parseServerMessage,
} from '@motion-arcade/protocol';
import { PocketLanesView } from './PocketLanesView.js';

const HOST_TOKEN_STORAGE_KEY = 'ma_host_token_v1';

interface SeatVisualState {
  lit: boolean;
  pressCount: number;
}

interface NetworkInfoSnapshot {
  protocol: 'http' | 'https';
  tlsEnabled: boolean;
  requestOrigin: string;
  isLocalhost: boolean;
  isHttps: boolean;
  publicOrigin: string | null;
  lanOrigins: string[];
}

const SEAT_META: Record<number, { label: string; badge: string; colorClass: string }> = {
  1: { label: 'Seat 1', badge: '◆ P1', colorClass: 'seat-1' },
  2: { label: 'Seat 2', badge: '● P2', colorClass: 'seat-2' },
  3: { label: 'Seat 3', badge: '▲ P3', colorClass: 'seat-3' },
  4: { label: 'Seat 4', badge: '■ P4', colorClass: 'seat-4' },
};

function buildWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

function parseValidOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host.endsWith('.localhost')
    );
  } catch {
    return true;
  }
}

export function App() {
  const wsRef = useRef<WebSocket | null>(null);
  const seatSignalsRef = useRef<Record<number, SeatVisualState>>({});
  const gameModuleRef = useRef<GameModule<PocketLanesState> | null>(null);
  const gameStateRef = useRef<PocketLanesState | null>(null);
  const pendingInputsRef = useRef<SeatTickInput[]>([]);
  const submittedResultsRoundRef = useRef<string | null>(null);
  const lastFeedbackKeyRef = useRef<string>('');

  const [connectionState, setConnectionState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [roster, setRoster] = useState<RosterSnapshot | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [networkInfo, setNetworkInfo] = useState<NetworkInfoSnapshot | null>(null);
  const [selectedLanOrigin, setSelectedLanOrigin] = useState<string>('');
  const [customOrigin, setCustomOrigin] = useState<string>('');
  const [statusMessage, setStatusMessage] = useState<string>('Connecting to relay...');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const [seatSignals, setSeatSignals] = useState<Record<number, SeatVisualState>>({});
  const [gameState, setGameState] = useState<PocketLanesState | null>(null);
  const [results, setResults] = useState<ResultsSummary | null>(null);
  const [hostTabHidden, setHostTabHidden] = useState<boolean>(false);

  const fetchNetworkInfo = useCallback(async () => {
    try {
      const res = await fetch('/api/network-info', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as NetworkInfoSnapshot;
      setNetworkInfo(data);
      setSelectedLanOrigin((prev) =>
        prev && data.lanOrigins.includes(prev) ? prev : (data.lanOrigins[0] ?? ''),
      );
    } catch {
      // Relay health check or network info unavailable; keep local state.
    }
  }, []);

  useEffect(() => {
    void fetchNetworkInfo();
  }, [fetchNetworkInfo]);

  useEffect(() => {
    const onVisibilityChange = () => {
      setHostTabHidden(document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const resolvedOriginInfo = useMemo(() => {
    const customParsed = parseValidOrigin(customOrigin);
    if (customOrigin.trim().length > 0 && !customParsed) {
      return {
        origin: null as string | null,
        mode: 'invalid-custom' as const,
      };
    }

    if (customParsed) {
      if (isLocalhostOrigin(customParsed)) {
        return {
          origin: null as string | null,
          mode: 'localhost-blocked' as const,
        };
      }
      return {
        origin: customParsed,
        mode: customParsed.startsWith('https://') ? ('https-ready' as const) : ('lan-http' as const),
      };
    }

    if (networkInfo?.publicOrigin && !isLocalhostOrigin(networkInfo.publicOrigin)) {
      return {
        origin: networkInfo.publicOrigin,
        mode: networkInfo.publicOrigin.startsWith('https://')
          ? ('https-ready' as const)
          : ('lan-http' as const),
      };
    }

    const windowOrigin = window.location.origin;
    if (!isLocalhostOrigin(windowOrigin)) {
      return {
        origin: windowOrigin,
        mode: windowOrigin.startsWith('https://') ? ('https-ready' as const) : ('lan-http' as const),
      };
    }

    const lanCandidate = selectedLanOrigin || networkInfo?.lanOrigins[0] || '';
    if (lanCandidate) {
      return {
        origin: lanCandidate,
        mode: lanCandidate.startsWith('https://') ? ('https-ready' as const) : ('lan-http' as const),
      };
    }

    return {
      origin: null as string | null,
      mode: 'localhost-blocked' as const,
    };
  }, [customOrigin, networkInfo, selectedLanOrigin]);

  const joinUrl = useMemo(() => {
    if (!roster || !resolvedOriginInfo.origin) return '';
    return `${resolvedOriginInfo.origin}/controller?code=${encodeURIComponent(roster.code)}`;
  }, [resolvedOriginInfo.origin, roster]);

  useEffect(() => {
    let cancelled = false;
    if (!joinUrl) {
      setQrDataUrl('');
      return;
    }
    QRCode.toDataURL(joinUrl, {
      margin: 2,
      width: 260,
      color: {
        dark: '#0b1020',
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [joinUrl]);

  const sendControllerTurnFeedback = useCallback((state: PocketLanesState) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const active = state.players[state.activePlayerIndex];
    const scores: Record<number, number> = {};
    for (const p of state.players) {
      scores[p.seat] = p.totalScore;
    }
    const key = `${state.roundId}:${active?.seat ?? 0}:${state.currentFrame}:${state.currentRoll}:${state.subPhase}:${state.lastCallout}:${JSON.stringify(scores)}`;
    if (key === lastFeedbackKeyRef.current) return;
    lastFeedbackKeyRef.current = key;

    ws.send(
      JSON.stringify({
        type: 'feedback',
        protocolVersion: PROTOCOL_VERSION,
        state: {
          gameId: POCKET_LANES_MANIFEST.id,
          activeSeat: active?.seat ?? null,
          activeName: active?.playerName ?? '',
          frame: state.currentFrame + 1,
          roll: state.currentRoll,
          subPhase: state.subPhase,
          callout: state.lastCallout,
          scores,
        },
      }),
    );
  }, []);

  const connectHost = useCallback((forceNewRoom = false) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.close();
    }
    setConnectionState('connecting');
    setErrorMessage(null);
    setCountdownSeconds(null);
    setGameState(null);
    setResults(null);
    gameModuleRef.current = null;
    gameStateRef.current = null;
    pendingInputsRef.current = [];
    submittedResultsRoundRef.current = null;
    lastFeedbackKeyRef.current = '';

    if (forceNewRoom) {
      sessionStorage.removeItem(HOST_TOKEN_STORAGE_KEY);
      seatSignalsRef.current = {};
      setSeatSignals({});
    }

    const ws = new WebSocket(buildWsUrl());
    wsRef.current = ws;

    ws.addEventListener('open', () => {
      setConnectionState('open');
      const savedToken = forceNewRoom ? null : sessionStorage.getItem(HOST_TOKEN_STORAGE_KEY);
      ws.send(
        JSON.stringify({
          type: 'create',
          protocolVersion: PROTOCOL_VERSION,
          gameId: POCKET_LANES_MANIFEST.id,
          ...(savedToken ? { hostToken: savedToken } : {}),
        }),
      );
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const parsed = parseServerMessage(event.data);
      if (!parsed.ok) {
        setErrorMessage(parsed.message);
        return;
      }
      const msg = parsed.value;
      switch (msg.type) {
        case 'created': {
          sessionStorage.setItem(HOST_TOKEN_STORAGE_KEY, msg.hostToken);
          setRoster(msg.roster);
          setGameState(null);
          setResults(null);
          gameStateRef.current = null;
          setStatusMessage(`Room ${msg.code} is live. Scan the QR code or enter the code on a phone.`);
          setErrorMessage(null);
          break;
        }
        case 'roster': {
          setRoster(msg.roster);
          if (msg.roster.status === 'lobby') {
            setCountdownSeconds(null);
            setGameState(null);
            setResults(null);
            gameModuleRef.current = null;
            gameStateRef.current = null;
            pendingInputsRef.current = [];
          }
          const nextSignals: Record<number, SeatVisualState> = { ...seatSignalsRef.current };
          let changed = false;
          for (let seat = 1; seat <= MAX_SEATS; seat++) {
            const p = msg.roster.players.find((item) => item.seat === seat);
            if (!p || !p.connected) {
              const existing = nextSignals[seat];
              if (existing?.lit) {
                nextSignals[seat] = { ...existing, lit: false };
                changed = true;
              }
            }
          }
          if (changed) {
            seatSignalsRef.current = nextSignals;
            setSeatSignals(nextSignals);
          }
          break;
        }
        case 'host_input': {
          if (msg.input.action === 'ping_seat') {
            const pressed = msg.input.phase === 'press';
            const current = seatSignalsRef.current[msg.seat] ?? { lit: false, pressCount: 0 };
            const nextCount = pressed ? current.pressCount + 1 : current.pressCount;
            const nextSignals: Record<number, SeatVisualState> = {
              ...seatSignalsRef.current,
              [msg.seat]: {
                lit: pressed,
                pressCount: nextCount,
              },
            };
            seatSignalsRef.current = nextSignals;
            setSeatSignals(nextSignals);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'feedback',
                  protocolVersion: PROTOCOL_VERSION,
                  seat: msg.seat,
                  state: {
                    lit: pressed,
                    pressCount: nextCount,
                  },
                }),
              );
            }
          } else if (gameStateRef.current) {
            pendingInputsRef.current.push({ seat: msg.seat, input: msg.input });
          }
          break;
        }
        case 'countdown': {
          setCountdownSeconds(msg.seconds);
          setResults(null);
          setStatusMessage(`Starting in ${msg.seconds}...`);
          break;
        }
        case 'round_started': {
          setCountdownSeconds(null);
          setResults(null);
          const mod = createPocketLanesModule(msg.roundId);
          const initialState = mod.create(msg.seed, msg.players);
          gameModuleRef.current = mod;
          gameStateRef.current = initialState;
          pendingInputsRef.current = [];
          submittedResultsRoundRef.current = null;
          lastFeedbackKeyRef.current = '';
          setGameState(initialState);
          setStatusMessage(`Round ${msg.roundId} live!`);
          sendControllerTurnFeedback(initialState);
          break;
        }
        case 'results': {
          setResults(msg.summary);
          setGameState(null);
          gameModuleRef.current = null;
          gameStateRef.current = null;
          setStatusMessage('Round complete!');
          break;
        }
        case 'error': {
          setErrorMessage(msg.message);
          break;
        }
      }
    });

    ws.addEventListener('close', () => {
      setConnectionState('closed');
      setStatusMessage('Disconnected from relay.');
    });
  }, [sendControllerTurnFeedback]);

  useEffect(() => {
    connectHost(false);
    return () => {
      wsRef.current?.close();
    };
  }, [connectHost]);

  // 60 Hz fixed simulation loop while playing Pocket Lanes
  useEffect(() => {
    if (roster?.status !== 'playing') {
      return;
    }

    let rafId = 0;
    let lastTime = performance.now();
    let accumulator = 0;
    let tickCount = 0;

    const frame = (now: number) => {
      const mod = gameModuleRef.current;
      const current = gameStateRef.current;
      if (!mod || !current) return;

      const delta = Math.min(100, now - lastTime);
      lastTime = now;

      if (!hostTabHidden) {
        accumulator += delta;
        let nextState = current;
        let stepped = false;

        while (accumulator >= FIXED_DT_MS) {
          const inputs = pendingInputsRef.current;
          pendingInputsRef.current = [];
          nextState = mod.step(nextState, inputs, tickCount);
          tickCount += 1;
          accumulator -= FIXED_DT_MS;
          stepped = true;
        }

        if (stepped) {
          gameStateRef.current = nextState;
          setGameState(nextState);
          sendControllerTurnFeedback(nextState);

          const summary = mod.getResult(nextState);
          if (summary && submittedResultsRoundRef.current !== summary.roundId) {
            submittedResultsRoundRef.current = summary.roundId;
            const ws = wsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'end_round',
                  protocolVersion: PROTOCOL_VERSION,
                  summary,
                }),
              );
            }
          }
        }
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [hostTabHidden, roster?.status, sendControllerTurnFeedback]);

  const handleStartRound = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    setErrorMessage(null);
    ws.send(
      JSON.stringify({
        type: 'start',
        protocolVersion: PROTOCOL_VERSION,
        gameId: POCKET_LANES_MANIFEST.id,
      }),
    );
  };

  const handleRematch = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'rematch', protocolVersion: PROTOCOL_VERSION }));
  };

  const handleReturnLobby = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'return_lobby', protocolVersion: PROTOCOL_VERSION }));
  };

  const seatSlots: Array<{ seat: number; player: PlayerSeatInfo | undefined }> = [];
  for (let seat = 1; seat <= MAX_SEATS; seat++) {
    seatSlots.push({
      seat,
      player: roster?.players.find((p) => p.seat === seat),
    });
  }

  const connectedCount = roster?.players.filter((p) => p.connected).length ?? 0;

  return (
    <div className="host-shell">
      <header className="host-header">
        <div>
          <p className="eyebrow">Motion Arcade · Host Screen</p>
          <h1>
            {roster?.status === 'playing'
              ? POCKET_LANES_MANIFEST.title
              : roster?.status === 'results'
                ? 'Final Standings'
                : 'Pair Your Phone Controllers'}
          </h1>
        </div>
        <div className="header-actions">
          <span className={`conn-pill conn-${connectionState}`} role="status" aria-live="polite">
            Relay: {connectionState === 'open' ? 'Connected' : connectionState}
          </span>
          <button type="button" className="btn-secondary" onClick={() => connectHost(true)}>
            New Room
          </button>
        </div>
      </header>

      {roster?.status === 'playing' && gameState ? (
        <main>
          <PocketLanesView
            gameState={gameState}
            paused={hostTabHidden}
            onReturnLobby={handleReturnLobby}
          />
        </main>
      ) : roster?.status === 'results' && results ? (
        <main className="results-panel">
          <h2>
            {results.tie ? 'Tie Game!' : `${results.standings[0]?.playerName ?? 'Winner'} Wins!`}
          </h2>
          <p className="status-text">{results.notes}</p>
          <table className="results-table">
            <caption>Pocket Lanes Final Results</caption>
            <thead>
              <tr>
                <th scope="col">Rank</th>
                <th scope="col">Player</th>
                <th scope="col">Pins Down</th>
              </tr>
            </thead>
            <tbody>
              {results.standings.map((row) => (
                <tr key={row.seat}>
                  <td>#{row.rank}</td>
                  <td>{row.playerName}</td>
                  <td>{row.score}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="results-actions">
            <button type="button" className="btn-primary" onClick={handleRematch}>
              Play Again (Rematch)
            </button>
            <button type="button" className="btn-secondary" onClick={handleReturnLobby}>
              Back to Lobby
            </button>
          </div>
        </main>
      ) : (
        <main className="host-main">
          <section className="pairing-panel" aria-labelledby="pairing-heading">
            <div className="pairing-heading-row">
              <h2 id="pairing-heading">Join This Room</h2>
              <span
                className={`origin-badge origin-${resolvedOriginInfo.mode}`}
                data-testid="origin-badge"
              >
                {resolvedOriginInfo.mode === 'https-ready'
                  ? 'HTTPS Reachable'
                  : resolvedOriginInfo.mode === 'lan-http'
                    ? 'Same-Wi-Fi HTTP'
                    : 'Localhost Blocked'}
              </span>
            </div>

            {resolvedOriginInfo.mode === 'lan-http' && (
              <div className="origin-banner banner-warn" role="status">
                <strong>Same-Wi-Fi HTTP fallback active.</strong> Phones on LTE/cellular cannot reach
                a local IP, and mobile browsers require <code>https://</code> for motion sensors. Run{' '}
                <code>npm run start:https</code> or paste your HTTPS tunnel URL below.
              </div>
            )}

            {(resolvedOriginInfo.mode === 'localhost-blocked' ||
              resolvedOriginInfo.mode === 'invalid-custom') && (
              <div className="origin-banner banner-danger" role="alert">
                <strong>
                  {resolvedOriginInfo.mode === 'invalid-custom'
                    ? 'Enter a valid http:// or https:// origin.'
                    : 'Phones cannot connect to localhost.'}
                </strong>{' '}
                Start an HTTPS tunnel (<code>npm run start:https</code>), open this host page from
                your <code>https://</code> URL, or paste a reachable HTTPS / LAN origin below.
              </div>
            )}

            <div className="pairing-card">
              <div className="qr-frame">
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={roster ? `QR code to join room ${roster.code}` : 'Room QR code'}
                    width={260}
                    height={260}
                  />
                ) : (
                  <div className="qr-placeholder">
                    {resolvedOriginInfo.origin
                      ? 'Generating QR…'
                      : 'Set a reachable HTTPS or LAN origin to display a phone QR code.'}
                  </div>
                )}
              </div>

              <div className="code-details">
                <p className="code-label">Room Code</p>
                <p className="room-code" data-testid="room-code">
                  {roster?.code ?? '----'}
                </p>
                <p className="join-url-label">Controller URL</p>
                <p className="join-url">
                  <code>{joinUrl || 'Waiting for a reachable non-localhost origin…'}</code>
                </p>

                {networkInfo && networkInfo.lanOrigins.length > 1 && !networkInfo.publicOrigin && (
                  <div className="override-field">
                    <label htmlFor="lan-select">LAN Interface</label>
                    <select
                      id="lan-select"
                      value={selectedLanOrigin}
                      onChange={(e) => setSelectedLanOrigin(e.target.value)}
                    >
                      {networkInfo.lanOrigins.map((origin) => (
                        <option key={origin} value={origin}>
                          {origin}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="override-field">
                  <label htmlFor="custom-origin">HTTPS Tunnel / Public Origin (recommended)</label>
                  <div className="origin-input-row">
                    <input
                      id="custom-origin"
                      type="url"
                      value={customOrigin}
                      onChange={(e) => setCustomOrigin(e.target.value)}
                      placeholder="https://your-tunnel.ngrok-free.app"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void fetchNetworkInfo()}
                    >
                      Refresh
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="game-picker-card">
              <p className="code-label">Selected Game</p>
              <h3>G01 · {POCKET_LANES_MANIFEST.title}</h3>
              <p className="status-text">{POCKET_LANES_MANIFEST.description}</p>
            </div>

            <div className="lobby-controls">
              {roster?.status === 'countdown' ? (
                <div className="countdown-box" role="status" aria-live="assertive">
                  <span className="countdown-num">{countdownSeconds ?? 3}</span>
                  <span>Launching {POCKET_LANES_MANIFEST.title}…</span>
                  <button type="button" className="btn-secondary" onClick={handleReturnLobby}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleStartRound}
                  disabled={!roster || connectedCount === 0 || roster.status !== 'lobby'}
                >
                  Start {POCKET_LANES_MANIFEST.title}
                </button>
              )}
              <p className="status-text" role="status" aria-live="polite">
                {statusMessage}
              </p>
              {errorMessage && (
                <p className="error-text" role="alert">
                  {errorMessage}
                </p>
              )}
            </div>
          </section>

          <section className="seats-panel" aria-labelledby="seats-heading">
            <div className="seats-header">
              <h2 id="seats-heading">
                Player Seats ({connectedCount}/{MAX_SEATS} connected)
              </h2>
              <p className="seats-hint">
                Press <strong>Light Up Seat</strong> on any joined phone to test pairing before
                starting.
              </p>
            </div>

            <div className="seats-grid">
              {seatSlots.map(({ seat, player }) => {
                const meta = SEAT_META[seat]!;
                const signal = seatSignals[seat] ?? { lit: false, pressCount: 0 };
                const isLit = Boolean(player?.connected && signal.lit);
                const stateLabel = !player
                  ? 'Open Seat'
                  : player.connected
                    ? player.ready
                      ? 'Connected · Ready'
                      : 'Connected'
                    : 'Reconnecting…';

                return (
                  <article
                    key={seat}
                    className={`seat-card ${meta.colorClass} ${player ? 'seat-occupied' : 'seat-empty'} ${isLit ? 'seat-lit' : ''}`}
                    data-seat={seat}
                    data-lit={isLit ? 'true' : 'false'}
                  >
                    <div className="seat-top">
                      <span className="seat-badge">{meta.badge}</span>
                      <span className="seat-state">{stateLabel}</span>
                    </div>

                    <h3 className="seat-name">
                      {player ? player.playerName : `Waiting for ${meta.label}`}
                    </h3>

                    <div className="seat-signal-bar">
                      <span className={`signal-indicator ${isLit ? 'is-on' : ''}`}>
                        {isLit ? 'SIGNAL LIT' : 'Idle'}
                      </span>
                      <span className="press-count">
                        Presses: <strong>{signal.pressCount}</strong>
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </main>
      )}
    </div>
  );
}
