import { useEffect, useRef } from 'react';
import {
  BALL_RADIUS,
  GUTTER_LIMIT_X,
  PIN_RADIUS,
  type PocketLanesState,
  TOTAL_FRAMES,
} from '@motion-arcade/pocket-lanes';

interface PocketLanesViewProps {
  gameState: PocketLanesState;
  paused: boolean;
  onReturnLobby: () => void;
}

const SEAT_COLORS: Record<number, string> = {
  1: '#38bdf8',
  2: '#fb7185',
  3: '#4ade80',
  4: '#fbbf24',
};

function formatRollCell(val: number | null, isStrike: boolean, isSpare: boolean, rollNum: 1 | 2): string {
  if (rollNum === 1) {
    if (val === null) return '·';
    if (isStrike) return 'X';
    if (val === 0) return '-';
    return String(val);
  }
  if (isStrike) return '';
  if (val === null) return '·';
  if (isSpare) return '/';
  if (val === 0) return '-';
  return String(val);
}

export function PocketLanesView({ gameState, paused, onReturnLobby }: PocketLanesViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activePlayer = gameState.players[gameState.activePlayerIndex];
  const activeColor = SEAT_COLORS[activePlayer?.seat ?? 1] ?? '#38bdf8';

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background pit
    ctx.fillStyle = '#090e1d';
    ctx.fillRect(0, 0, w, h);

    // Lane geometry (perspective-lite top-down view)
    const laneLeft = w * 0.2;
    const laneRight = w * 0.8;
    const laneWidth = laneRight - laneLeft;
    const laneTop = 30;
    const laneBottom = h - 30;
    const laneHeight = laneBottom - laneTop;

    const mapX = (normX: number) => w * 0.5 + normX * (laneWidth * 0.5);
    const mapY = (normY: number) => laneBottom - normY * laneHeight;

    // Gutters
    const gutterStartLeft = mapX(-1);
    const gutterInnerLeft = mapX(-GUTTER_LIMIT_X);
    const gutterInnerRight = mapX(GUTTER_LIMIT_X);
    const gutterEndRight = mapX(1);

    ctx.fillStyle = '#1b2238';
    ctx.fillRect(gutterStartLeft, laneTop, gutterInnerLeft - gutterStartLeft, laneHeight);
    ctx.fillRect(gutterInnerRight, laneTop, gutterEndRight - gutterInnerRight, laneHeight);

    // Wooden lane surface
    const woodGrad = ctx.createLinearGradient(0, laneTop, 0, laneBottom);
    woodGrad.addColorStop(0, '#c69353');
    woodGrad.addColorStop(1, '#e7b874');
    ctx.fillStyle = woodGrad;
    ctx.fillRect(gutterInnerLeft, laneTop, gutterInnerRight - gutterInnerLeft, laneHeight);

    // Subtle wood plank lines
    ctx.strokeStyle = 'rgba(110, 68, 22, 0.22)';
    ctx.lineWidth = 1;
    const planks = 10;
    const playWidth = gutterInnerRight - gutterInnerLeft;
    for (let i = 1; i < planks; i++) {
      const px = gutterInnerLeft + (playWidth * i) / planks;
      ctx.beginPath();
      ctx.moveTo(px, laneTop);
      ctx.lineTo(px, laneBottom);
      ctx.stroke();
    }

    // Foul line
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(gutterInnerLeft, mapY(0.05));
    ctx.lineTo(gutterInnerRight, mapY(0.05));
    ctx.stroke();

    // Aim guide while aiming
    if (gameState.subPhase === 'aiming') {
      const startX = mapX(gameState.aimX);
      const startY = mapY(0.04);
      const endX = mapX(gameState.aimX * 0.88);
      const endY = mapY(0.55);

      ctx.save();
      ctx.strokeStyle = activeColor;
      ctx.lineWidth = 4;
      ctx.setLineDash([10, 8]);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(endX, endY);
      ctx.stroke();
      ctx.restore();

      // Preview ball on foul line
      ctx.beginPath();
      ctx.arc(startX, startY, BALL_RADIUS * (laneWidth * 0.34), 0, Math.PI * 2);
      ctx.fillStyle = activeColor;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#0b1020';
      ctx.stroke();
    }

    // Pins
    for (const pin of gameState.pins) {
      const px = mapX(pin.x);
      const py = mapY(pin.y);
      const r = PIN_RADIUS * (laneWidth * 0.36);
      ctx.save();
      if (pin.knocked) {
        ctx.globalAlpha = 0.28;
        ctx.translate(px + 6, py - 4);
        ctx.rotate(0.75);
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-r * 0.6, -r * 1.3, r * 1.2, r * 2.2);
      } else {
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#dc2626';
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(px, py, r * 0.35, 0, Math.PI * 2);
        ctx.fillStyle = '#dc2626';
        ctx.fill();
      }
      ctx.restore();
    }

    // Active rolling ball
    if (gameState.ball.active) {
      const bx = mapX(gameState.ball.x);
      const by = mapY(gameState.ball.y);
      const br = BALL_RADIUS * (laneWidth * 0.34);
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fillStyle = activeColor;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#0b1020';
      ctx.stroke();
    }
  }, [activeColor, gameState]);

  return (
    <section className="game-stage" aria-labelledby="game-title">
      <div className="game-topbar">
        <div>
          <p className="eyebrow">G01 · Pocket Lanes</p>
          <h2 id="game-title">
            {activePlayer
              ? `${activePlayer.playerName}'s Turn · Frame ${gameState.currentFrame + 1}/${TOTAL_FRAMES} · Roll ${gameState.currentRoll}`
              : 'Pocket Lanes'}
          </h2>
        </div>
        <div className="game-topbar-actions">
          <span className="callout-pill" role="status" aria-live="polite">
            {paused ? 'PAUSED (Tab Hidden)' : gameState.lastCallout}
          </span>
          <button type="button" className="btn-secondary" onClick={onReturnLobby}>
            Back to Lobby
          </button>
        </div>
      </div>

      <div className="game-layout">
        <div className="lane-canvas-wrap">
          <canvas
            ref={canvasRef}
            width={760}
            height={440}
            aria-label="Pocket Lanes ten-pin bowling lane"
          />
        </div>

        <div className="scoreboard-wrap">
          <table>
            <caption>Three-Frame Pins-Down Scoreboard</caption>
            <thead>
              <tr>
                <th scope="col">Player</th>
                <th scope="col">F1</th>
                <th scope="col">F2</th>
                <th scope="col">F3</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {gameState.players.map((p, idx) => {
                const isTurn = idx === gameState.activePlayerIndex && gameState.subPhase !== 'finished';
                return (
                  <tr key={p.seat} className={isTurn ? 'active-row' : undefined}>
                    <th scope="row">
                      <span
                        className="seat-dot"
                        style={{ backgroundColor: SEAT_COLORS[p.seat] ?? '#38bdf8' }}
                        aria-hidden="true"
                      />
                      {p.playerName}
                    </th>
                    {p.frames.map((frame, fIdx) => (
                      <td key={fIdx}>
                        <span className="frame-rolls">
                          {formatRollCell(frame.roll1, frame.isStrike, frame.isSpare, 1)}
                          {frame.isStrike
                            ? ''
                            : ` ${formatRollCell(frame.roll2, frame.isStrike, frame.isSpare, 2)}`}
                        </span>
                        <span className="frame-sum">{frame.frameTotal}</span>
                      </td>
                    ))}
                    <td className="total-cell">{p.totalScore}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
