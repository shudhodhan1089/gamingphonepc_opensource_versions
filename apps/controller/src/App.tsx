import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  type ActionName,
  type ControlLayout,
  type InputPhase,
  LOBBY_PING_LAYOUT,
  PROTOCOL_VERSION,
  type ResultsSummary,
  type RosterSnapshot,
  normalizeRoomCode,
  parseServerMessage,
} from '@motion-arcade/protocol';

const CONTROLLER_SESSION_KEY = 'ma_controller_session_v1';

interface StoredSession {
  code: string;
  reconnectToken: string;
}

interface GameFeedbackState {
  activeSeat: number | null;
  activeName: string;
  frame: number;
  roll: number;
  subPhase: string;
  callout: string;
  scores: Record<string, number>;
}

type MotionStatus = 'idle' | 'requesting' | 'enabled' | 'unavailable';

const SEAT_BADGES: Record<number, { label: string; symbol: string; colorClass: string }> = {
  1: { label: 'Seat 1', symbol: '◆', colorClass: 'seat-1' },
  2: { label: 'Seat 2', symbol: '●', colorClass: 'seat-2' },
  3: { label: 'Seat 3', symbol: '▲', colorClass: 'seat-3' },
  4: { label: 'Seat 4', symbol: '■', colorClass: 'seat-4' },
};

function buildWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

function readStoredSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(CONTROLLER_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof parsed.code === 'string' && typeof parsed.reconnectToken === 'string') {
      return { code: parsed.code, reconnectToken: parsed.reconnectToken };
    }
    return null;
  } catch {
    return null;
  }
}

export function App() {
  const initialQueryCode = normalizeRoomCode(
    new URLSearchParams(window.location.search).get('code') ?? '',
  );

  const wsRef = useRef<WebSocket | null>(null);
  const seqRef = useRef<number>(0);
  const isPressedRef = useRef<boolean>(false);
  const swingHeldRef = useRef<boolean>(false);
  const lastAimSentAtRef = useRef<number>(0);
  const lastSwingSentAtRef = useRef<number>(0);
  const swipeStartRef = useRef<{ y: number; time: number } | null>(null);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

  const [codeInput, setCodeInput] = useState<string>(initialQueryCode);
  const [nameInput, setNameInput] = useState<string>('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<'idle' | 'connecting' | 'open' | 'closed'>('idle');
  const [seat, setSeat] = useState<number | null>(null);
  const [playerName, setPlayerName] = useState<string>('');
  const [roomCode, setRoomCode] = useState<string>('');
  const [roster, setRoster] = useState<RosterSnapshot | null>(null);
  const [layout, setLayout] = useState<ControlLayout>(LOBBY_PING_LAYOUT);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const [isReady, setIsReady] = useState<boolean>(false);
  const [isHolding, setIsHolding] = useState<boolean>(false);
  const [swingHolding, setSwingHolding] = useState<boolean>(false);
  const [hostLitAck, setHostLitAck] = useState<boolean>(false);
  const [hostPressCount, setHostPressCount] = useState<number>(0);
  const [aimValue, setAimValue] = useState<number>(0);
  const [swipeProgress, setSwipeProgress] = useState<number>(0);
  const [gameFeedback, setGameFeedback] = useState<GameFeedbackState | null>(null);
  const [results, setResults] = useState<ResultsSummary | null>(null);
  const [motionStatus, setMotionStatus] = useState<MotionStatus>('idle');
  const [motionNote, setMotionNote] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);

  const sendInput = useCallback(
    (action: ActionName, phase: InputPhase, value: number) => {
      const ws = wsRef.current;
      const roundId = roster?.roundId ?? 'lobby-1';
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const clamped = Math.max(-1, Math.min(1, Number.isFinite(value) ? value : 0));
      seqRef.current += 1;
      ws.send(
        JSON.stringify({
          type: 'input',
          protocolVersion: PROTOCOL_VERSION,
          roundId,
          seq: seqRef.current,
          action,
          phase,
          value: clamped,
          clientTs: Math.round(performance.now()),
        }),
      );
    },
    [roster?.roundId],
  );

  const releaseHeldInputs = useCallback(() => {
    if (isPressedRef.current) {
      isPressedRef.current = false;
      setIsHolding(false);
      sendInput('ping_seat', 'release', 0);
    }
    if (swingHeldRef.current) {
      swingHeldRef.current = false;
      setSwingHolding(false);
      sendInput('primary', 'release', 0);
    }
  }, [sendInput]);

  const connectAndSend = useCallback(
    (
      handshake:
        | { mode: 'join'; code: string; playerName?: string }
        | { mode: 'resume'; code: string; reconnectToken: string },
    ) => {
      if (wsRef.current) {
        wsRef.current.close();
      }

      setConnectionState('connecting');
      setServerError(null);
      setSubmitting(true);

      let receivedError = false;
      let opened = false;
      const ws = new WebSocket(buildWsUrl());
      wsRef.current = ws;

      ws.addEventListener('open', () => {
        opened = true;
        setConnectionState('open');
        if (handshake.mode === 'resume') {
          ws.send(
            JSON.stringify({
              type: 'resume',
              protocolVersion: PROTOCOL_VERSION,
              code: handshake.code,
              reconnectToken: handshake.reconnectToken,
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              type: 'join',
              protocolVersion: PROTOCOL_VERSION,
              code: handshake.code,
              ...(handshake.playerName ? { playerName: handshake.playerName } : {}),
            }),
          );
        }
      });

      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        const parsed = parseServerMessage(event.data);
        if (!parsed.ok) {
          receivedError = true;
          setServerError(parsed.message);
          setSubmitting(false);
          return;
        }
        const msg = parsed.value;
        switch (msg.type) {
          case 'joined': {
            sessionStorage.setItem(
              CONTROLLER_SESSION_KEY,
              JSON.stringify({
                code: msg.code,
                reconnectToken: msg.reconnectToken,
              }),
            );
            setSeat(msg.seat);
            setPlayerName(msg.playerName);
            setRoomCode(msg.code);
            setRoster(msg.roster);
            setLayout(msg.layout);
            const me = msg.roster.players.find((p) => p.seat === msg.seat);
            setIsReady(Boolean(me?.ready));
            setServerError(null);
            setSubmitting(false);
            break;
          }
          case 'roster': {
            setRoster(msg.roster);
            if (msg.roster.status === 'lobby') {
              setCountdownSeconds(null);
              setResults(null);
              setGameFeedback(null);
              setAimValue(0);
            }
            break;
          }
          case 'layout': {
            setLayout(msg.layout);
            break;
          }
          case 'countdown': {
            setCountdownSeconds(msg.seconds);
            setResults(null);
            break;
          }
          case 'round_started': {
            setCountdownSeconds(null);
            setResults(null);
            setLayout(msg.layout);
            setAimValue(0);
            setRoster((prev) =>
              prev ? { ...prev, status: 'playing', roundId: msg.roundId } : prev,
            );
            break;
          }
          case 'feedback': {
            if (typeof msg.state.lit === 'boolean') {
              setHostLitAck(msg.state.lit);
            }
            if (typeof msg.state.pressCount === 'number') {
              setHostPressCount(msg.state.pressCount);
            }
            if (typeof msg.state.gameId === 'string') {
              setGameFeedback({
                activeSeat:
                  typeof msg.state.activeSeat === 'number' ? msg.state.activeSeat : null,
                activeName:
                  typeof msg.state.activeName === 'string' ? msg.state.activeName : '',
                frame: typeof msg.state.frame === 'number' ? msg.state.frame : 1,
                roll: typeof msg.state.roll === 'number' ? msg.state.roll : 1,
                subPhase:
                  typeof msg.state.subPhase === 'string' ? msg.state.subPhase : 'aiming',
                callout:
                  typeof msg.state.callout === 'string' ? msg.state.callout : '',
                scores:
                  typeof msg.state.scores === 'object' && msg.state.scores !== null
                    ? (msg.state.scores as Record<string, number>)
                    : {},
              });
            }
            break;
          }
          case 'results': {
            setResults(msg.summary);
            setSwingHolding(false);
            swingHeldRef.current = false;
            break;
          }
          case 'error': {
            receivedError = true;
            setServerError(msg.message);
            setSubmitting(false);
            if (msg.fatal) {
              sessionStorage.removeItem(CONTROLLER_SESSION_KEY);
              setSeat(null);
              setRoster(null);
              setIsHolding(false);
              isPressedRef.current = false;
              swingHeldRef.current = false;
            }
            break;
          }
        }
      });

      ws.addEventListener('error', () => {
        setServerError(
          window.location.protocol === 'https:'
            ? 'Unable to reach the secure WebSocket relay (/ws). Confirm the host server and HTTPS tunnel are running.'
            : 'Unable to reach the game relay (/ws). Ensure your phone and computer are on the same Wi-Fi, or use an HTTPS tunnel.',
        );
      });

      ws.addEventListener('close', () => {
        isPressedRef.current = false;
        swingHeldRef.current = false;
        setIsHolding(false);
        setSwingHolding(false);
        setConnectionState('closed');
        setSubmitting(false);
        if (!opened && !receivedError) {
          setServerError(
            window.location.protocol === 'https:'
              ? 'Connection to the secure WebSocket relay (/ws) closed before joining.'
              : 'Could not connect to the server over HTTP/WS. Ensure both devices share Wi-Fi or use an HTTPS tunnel.',
          );
        }
      });
    },
    [],
  );

  useEffect(() => {
    const stored = readStoredSession();
    if (stored && (!initialQueryCode || initialQueryCode === stored.code)) {
      connectAndSend({
        mode: 'resume',
        code: stored.code,
        reconnectToken: stored.reconnectToken,
      });
    } else if (initialQueryCode.length === 4) {
      connectAndSend({ mode: 'join', code: initialQueryCode });
    }

    return () => {
      wsRef.current?.close();
    };
  }, [connectAndSend, initialQueryCode]);

  useEffect(() => {
    const onBlur = () => releaseHeldInputs();
    const onVisibility = () => {
      if (document.hidden) releaseHeldInputs();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [releaseHeldInputs]);

  // Listen to motion events only when enabled and currently playing
  useEffect(() => {
    if (motionStatus !== 'enabled' || roster?.status !== 'playing') {
      return;
    }

    const onMotion = (e: DeviceMotionEvent) => {
      if (!swingHeldRef.current) return;
      const now = performance.now();
      if (now - lastSwingSentAtRef.current < 33) return;
      const acc = e.acceleration ?? e.accelerationIncludingGravity;
      if (!acc) return;
      const y = typeof acc.y === 'number' && Number.isFinite(acc.y) ? acc.y : 0;
      const z = typeof acc.z === 'number' && Number.isFinite(acc.z) ? acc.z : 0;
      const magnitude = Math.hypot(y, z);
      const normalized = Math.min(1, Math.max(0, (magnitude - 2) / 16));
      if (normalized > 0.1) {
        lastSwingSentAtRef.current = now;
        sendInput('swing', 'value', normalized);
      }
    };

    window.addEventListener('devicemotion', onMotion);
    return () => {
      window.removeEventListener('devicemotion', onMotion);
    };
  }, [motionStatus, roster?.status, sendInput]);

  const handleEnableMotion = async () => {
    if (typeof window === 'undefined' || typeof DeviceMotionEvent === 'undefined') {
      setMotionStatus('unavailable');
      setMotionNote('Motion sensors unavailable here; using touch controls.');
      return;
    }

    setMotionStatus('requesting');
    setMotionNote('Checking motion sensors...');

    try {
      const dmEvent = DeviceMotionEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>;
      };
      if (typeof dmEvent.requestPermission === 'function') {
        const result = await dmEvent.requestPermission();
        if (result !== 'granted') {
          setMotionStatus('unavailable');
          setMotionNote('Motion permission denied; touch controls are ready.');
          return;
        }
      }
    } catch {
      setMotionStatus('unavailable');
      setMotionNote('Motion permission blocked; using touch controls.');
      return;
    }

    let gotUsableSample = false;
    const onProbe = (e: DeviceMotionEvent) => {
      const acc = e.acceleration ?? e.accelerationIncludingGravity;
      if (
        acc &&
        ((typeof acc.x === 'number' && Number.isFinite(acc.x)) ||
          (typeof acc.y === 'number' && Number.isFinite(acc.y)) ||
          (typeof acc.z === 'number' && Number.isFinite(acc.z)))
      ) {
        gotUsableSample = true;
        window.removeEventListener('devicemotion', onProbe);
        setMotionStatus('enabled');
        setMotionNote('Motion active: hold Swing & Bowl, swing forward, and release.');
      }
    };

    window.addEventListener('devicemotion', onProbe);
    window.setTimeout(() => {
      window.removeEventListener('devicemotion', onProbe);
      if (!gotUsableSample) {
        setMotionStatus('unavailable');
        setMotionNote('No motion samples detected within 2s; touch controls remain active.');
      }
    }, 2000);
  };

  const validateCode = (value: string): string | null => {
    const normalized = normalizeRoomCode(value);
    if (normalized.length !== 4) {
      return 'Enter the 4-character room code shown on the host screen.';
    }
    return null;
  };

  const handleJoinSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const normalized = normalizeRoomCode(codeInput);
    const validationErr = validateCode(normalized);
    if (validationErr) {
      setCodeError(validationErr);
      codeInputRef.current?.focus();
      return;
    }
    setCodeError(null);
    connectAndSend({
      mode: 'join',
      code: normalized,
      ...(nameInput.trim() ? { playerName: nameInput.trim() } : {}),
    });
  };

  const handlePressStart = () => {
    if (isPressedRef.current) return;
    isPressedRef.current = true;
    setIsHolding(true);
    sendInput('ping_seat', 'press', 1);
  };

  const handleAimChange = (nextVal: number) => {
    setAimValue(nextVal);
    const now = performance.now();
    if (now - lastAimSentAtRef.current >= 33) {
      lastAimSentAtRef.current = now;
      sendInput('aim_x', 'value', nextVal);
    }
  };

  const handleBowlNow = (power: number) => {
    sendInput('aim_x', 'value', aimValue);
    sendInput('roll', 'value', Math.max(0.35, Math.min(1, power)));
  };

  const handleToggleReady = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const nextReady = !isReady;
    setIsReady(nextReady);
    ws.send(
      JSON.stringify({
        type: 'ready',
        protocolVersion: PROTOCOL_VERSION,
        ready: nextReady,
      }),
    );
  };

  const handleLeave = () => {
    releaseHeldInputs();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'leave', protocolVersion: PROTOCOL_VERSION }));
      ws.close();
    }
    sessionStorage.removeItem(CONTROLLER_SESSION_KEY);
    setSeat(null);
    setRoster(null);
    setRoomCode('');
    setHostLitAck(false);
    setHostPressCount(0);
    setServerError(null);
    setResults(null);
    setGameFeedback(null);
  };

  if (seat === null) {
    return (
      <div className="ctrl-shell">
        <header className="ctrl-header">
          <p className="eyebrow">Motion Arcade</p>
          <h1>Phone Controller</h1>
        </header>

        <main className="ctrl-main">
          <form className="join-form" onSubmit={handleJoinSubmit} noValidate>
            <div className="field">
              <label htmlFor="room-code">
                Room Code <span aria-hidden="true">*</span>
              </label>
              <span id="room-code-hint" className="hint">
                4 characters shown beside the QR code on the computer.
              </span>
              <input
                ref={codeInputRef}
                id="room-code"
                name="code"
                type="text"
                maxLength={4}
                required
                aria-required="true"
                aria-invalid={codeError ? 'true' : undefined}
                aria-describedby={codeError ? 'room-code-hint room-code-error' : 'room-code-hint'}
                value={codeInput}
                onChange={(e) => {
                  setCodeInput(e.target.value.toUpperCase());
                  if (codeError) setCodeError(null);
                }}
                onBlur={() => {
                  if (codeInput.trim().length > 0) {
                    setCodeError(validateCode(codeInput));
                  }
                }}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
              />
              {codeError && (
                <p id="room-code-error" className="error-msg" role="alert">
                  {codeError}
                </p>
              )}
            </div>

            <div className="field">
              <label htmlFor="player-name">Nickname (optional)</label>
              <input
                id="player-name"
                name="playerName"
                type="text"
                maxLength={20}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                autoComplete="nickname"
                enterKeyHint="go"
              />
            </div>

            {serverError && (
              <p className="error-msg" role="alert">
                {serverError}
              </p>
            )}

            <button type="submit" className="btn-join" disabled={submitting}>
              {submitting ? 'Joining…' : 'Join Room'}
            </button>
          </form>
        </main>
      </div>
    );
  }

  const badge = SEAT_BADGES[seat] ?? SEAT_BADGES[1]!;
  const primaryControl = layout.controls[0];
  const isPlaying = roster?.status === 'playing';
  const isCountdown = roster?.status === 'countdown';
  const isResults = roster?.status === 'results';
  const isMyTurn =
    gameFeedback?.activeSeat === null || gameFeedback?.activeSeat === undefined
      ? seat === 1
      : gameFeedback.activeSeat === seat;
  const myScore = gameFeedback?.scores[String(seat)] ?? 0;

  return (
    <div className={`ctrl-shell ${badge.colorClass}`}>
      <header className="ctrl-header seat-banner">
        <div className="seat-identity">
          <span className="seat-chip">
            {badge.symbol} {badge.label}
          </span>
          <h1>{playerName}</h1>
        </div>
        <div className="room-meta">
          <span>Room {roomCode}</span>
          <span className="conn-tag" role="status" aria-live="polite">
            {connectionState === 'open'
              ? roster?.hostConnected === false
                ? 'Host reconnecting…'
                : 'Connected'
              : connectionState === 'connecting'
                ? 'Connecting…'
                : 'Disconnected'}
          </span>
          {connectionState === 'closed' && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                const stored = readStoredSession();
                if (stored) {
                  connectAndSend({
                    mode: 'resume',
                    code: stored.code,
                    reconnectToken: stored.reconnectToken,
                  });
                }
              }}
            >
              Reconnect
            </button>
          )}
        </div>
      </header>

      {isCountdown && (
        <main className="ctrl-main ctrl-center">
          <div className="turn-card">
            <p className="eyebrow">Pocket Lanes</p>
            <p className="countdown-big">{countdownSeconds ?? 3}</p>
            <p className="prompt-text">Get ready! Watching the host screen…</p>
          </div>
        </main>
      )}

      {isPlaying && (
        <main className="ctrl-main ctrl-pad">
          <div className={`turn-card ${isMyTurn ? 'turn-active' : 'turn-wait'}`}>
            <div className="turn-top">
              <strong>
                {isMyTurn
                  ? `YOUR TURN · Frame ${gameFeedback?.frame ?? 1}/3 · Roll ${gameFeedback?.roll ?? 1}`
                  : `Watching ${gameFeedback?.activeName || 'next bowler'}…`}
              </strong>
              <span>Score: {myScore}</span>
            </div>
            {gameFeedback?.callout && <p className="hint">{gameFeedback.callout}</p>}
          </div>

          {serverError && (
            <p className="error-msg" role="alert">
              {serverError}
            </p>
          )}

          <div className="bowling-controls">
            <div className="field">
              <label htmlFor="aim-slider">Aim Lane ({aimValue.toFixed(2)})</label>
              <input
                id="aim-slider"
                type="range"
                min={-0.95}
                max={0.95}
                step={0.05}
                value={aimValue}
                disabled={!isMyTurn || gameFeedback?.subPhase !== 'aiming'}
                onChange={(e) => handleAimChange(Number(e.target.value))}
              />
            </div>

            <div
              className={`swipe-pad ${!isMyTurn || gameFeedback?.subPhase !== 'aiming' ? 'is-disabled' : ''}`}
              onPointerDown={(e) => {
                if (!isMyTurn || gameFeedback?.subPhase !== 'aiming') return;
                e.currentTarget.setPointerCapture(e.pointerId);
                swipeStartRef.current = { y: e.clientY, time: performance.now() };
                setSwipeProgress(0);
              }}
              onPointerMove={(e) => {
                if (!swipeStartRef.current) return;
                const deltaY = swipeStartRef.current.y - e.clientY;
                setSwipeProgress(Math.max(0, Math.min(1, deltaY / 120)));
              }}
              onPointerUp={(e) => {
                const start = swipeStartRef.current;
                swipeStartRef.current = null;
                setSwipeProgress(0);
                if (!start || !isMyTurn || gameFeedback?.subPhase !== 'aiming') return;
                const deltaY = start.y - e.clientY;
                const dt = Math.max(40, performance.now() - start.time);
                if (deltaY >= 24) {
                  const speed = Math.min(1, Math.max(0.45, (deltaY / dt) * 1.4));
                  handleBowlNow(speed);
                }
              }}
              onPointerCancel={() => {
                swipeStartRef.current = null;
                setSwipeProgress(0);
              }}
            >
              <span className="action-title">Swipe Up to Bowl</span>
              <span className="action-sub">
                {swipeProgress > 0
                  ? `Power ${Math.round(swipeProgress * 100)}%`
                  : isMyTurn
                    ? 'Drag upward across this pad'
                    : 'Wait for your turn'}
              </span>
            </div>

            <div className="bowl-button-row">
              <button
                type="button"
                className="btn-join"
                disabled={!isMyTurn || gameFeedback?.subPhase !== 'aiming'}
                onClick={() => handleBowlNow(0.82)}
              >
                Tap to Bowl
              </button>

              {motionStatus === 'enabled' ? (
                <button
                  type="button"
                  className={`btn-secondary ${swingHolding ? 'is-ready' : ''}`}
                  disabled={!isMyTurn || gameFeedback?.subPhase !== 'aiming'}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    if (!isMyTurn || gameFeedback?.subPhase !== 'aiming') return;
                    swingHeldRef.current = true;
                    setSwingHolding(true);
                    sendInput('aim_x', 'value', aimValue);
                    sendInput('primary', 'press', 1);
                  }}
                  onPointerUp={() => {
                    if (!swingHeldRef.current) return;
                    swingHeldRef.current = false;
                    setSwingHolding(false);
                    sendInput('primary', 'release', 0);
                  }}
                  onPointerCancel={() => releaseHeldInputs()}
                >
                  {swingHolding ? 'Swing & Release!' : 'Hold & Swing'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={motionStatus === 'requesting'}
                  onClick={() => void handleEnableMotion()}
                >
                  {motionStatus === 'requesting' ? 'Checking Motion…' : 'Enable Motion'}
                </button>
              )}
            </div>
            {motionNote && <p className="hint">{motionNote}</p>}
          </div>
        </main>
      )}

      {isResults && results && (
        <main className="ctrl-main ctrl-center">
          <div className="turn-card">
            <p className="eyebrow">Final Standings</p>
            {results.standings.map((s) => (
              <p key={s.seat} className={s.seat === seat ? 'my-result' : undefined}>
                #{s.rank} · {s.playerName} — <strong>{s.score}</strong> pins
              </p>
            ))}
            <p className="hint">Waiting for host to rematch or return to lobby.</p>
          </div>
        </main>
      )}

      {!isCountdown && !isPlaying && !isResults && (
        <main className="ctrl-main ctrl-pad">
          <p className="prompt-text">{layout.prompt}</p>

          {serverError && (
            <p className="error-msg" role="alert">
              {serverError}
            </p>
          )}

          <button
            type="button"
            className={`btn-action ${isHolding ? 'is-holding' : ''} ${hostLitAck ? 'is-host-lit' : ''}`}
            aria-pressed={isHolding}
            onPointerDown={(e) => {
              e.preventDefault();
              handlePressStart();
            }}
            onPointerUp={() => releaseHeldInputs()}
            onPointerCancel={() => releaseHeldInputs()}
            onKeyDown={(e) => {
              if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
                e.preventDefault();
                handlePressStart();
              }
            }}
            onKeyUp={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                releaseHeldInputs();
              }
            }}
          >
            <span className="action-title">{primaryControl?.label ?? 'Light Up Seat'}</span>
            <span className="action-sub">
              {hostLitAck ? 'Host Seat Lit!' : isHolding ? 'Sending signal…' : 'Press & hold'}
            </span>
          </button>

          <div className="ack-row" role="status" aria-live="polite">
            <span>
              Host status: <strong>{hostLitAck ? 'LIT' : 'Idle'}</strong>
            </span>
            <span>
              Confirmed presses: <strong>{hostPressCount}</strong>
            </span>
          </div>

          <div className="ctrl-footer-actions">
            <button
              type="button"
              className={`btn-secondary ${isReady ? 'is-ready' : ''}`}
              aria-pressed={isReady}
              onClick={handleToggleReady}
            >
              {isReady ? 'Ready ✓' : 'Mark Ready'}
            </button>
            <button type="button" className="btn-leave" onClick={handleLeave}>
              Leave Room
            </button>
          </div>
        </main>
      )}
    </div>
  );
}
