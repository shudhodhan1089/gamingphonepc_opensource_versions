# Motion Arcade

Browser-based local multiplayer arcade where a computer hosts and renders the game while 1–4 phones connect via QR code or room code to act as controllers.

## Workspace Layout

- `apps/host` — Host lobby, QR pairing display, seat light-up monitor, and game host shell (React + Vite)
- `apps/controller` — Phone controller UI with QR auto-join, manual room code form, session resume, and seat input (React + Vite)
- `apps/relay` — Single-origin Node.js HTTP/HTTPS + WebSocket (`/ws`) server serving host (`/`), controller (`/controller`), `/api/network-info`, and room/seat management
- `packages/protocol` — Shared v1 message schemas, bounds validation, and room code helpers
- `packages/game-core` — Pure TypeScript fixed-tick constants, seeded PRNG, input sequence tracker, and game module contracts
- `execution/` — Repeatable automation scripts (including `start_https_tunnel.py` for HTTPS tunnel launch)

## Requirements

- Node.js `>=22.0.0` (pinned in `.nvmrc`)
- npm workspaces

## Commands

```sh
# Install dependencies from lockfile
npm ci

# Lint, typecheck, build, and test all workspaces
npm run lint
npm run typecheck
npm run build
npm test

# Start production single-origin server with automatic HTTPS tunnel (recommended for phones)
npm run start:https

# Start production single-origin server directly (same-Wi-Fi LAN IP or behind reverse proxy)
npm start

# Start development servers (Vite host/controller + relay)
npm run dev
```

## Connecting Phones (HTTPS vs. Local Wi-Fi)

Phones **cannot** connect to `http://localhost:3000` (on a phone, `localhost` points to the phone itself, and mobile browsers require `https://` + `wss://` for device motion permissions and cellular/LTE access).

1. **Recommended (works on LTE and Wi-Fi, enables motion sensors):**
   Run `npm run start:https` (requires `ngrok` configured on your machine) or expose port `3000` via any HTTPS tunnel/reverse proxy and run:
   ```sh
   PUBLIC_ORIGIN=https://your-public-domain.example TRUST_PROXY=1 npm start
   ```
   The Host screen automatically encodes the reachable `https://` origin into the QR code.
2. **Self-hosted / Local TLS certificates:**
   ```sh
   TLS_CERT_PATH=/path/to/cert.pem TLS_KEY_PATH=/path/to/key.pem PUBLIC_ORIGIN=https://your-host.local:3000 npm start
   ```
3. **Same-Wi-Fi fallback (no motion sensors on mobile Safari/Chrome):**
   If you run plain `npm start` without `PUBLIC_ORIGIN`, the Host screen inspects `/api/network-info` and automatically switches the QR code to your computer's LAN IP (for example `http://192.168.x.x:3000`) instead of `localhost`. Both the computer and phone must be on the same Wi-Fi network.

## Deploying to Production

Motion Arcade serves `apps/host`, `apps/controller`, and `/ws` from a single Node.js process (`apps/relay`) with `/health` health checks and automatic platform origin detection (`PUBLIC_ORIGIN`, `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN`, `FLY_APP_NAME`).

- **Render:** Connect the repository using the included `render.yaml` (`npm ci && npm run build`, `npm start`, health check `/health`).
- **Docker / Fly.io / Railway:** Build and run the included `Dockerfile`:
  ```sh
  docker build -t motion-arcade .
  docker run -p 3000:3000 -e PUBLIC_ORIGIN=https://your-domain.example motion-arcade
  ```
- **Reverse Proxy Notes:** Enable WebSocket upgrades on `/ws`, pass `X-Forwarded-Proto` and `X-Forwarded-Host` (`TRUST_PROXY=1`), and set idle proxy timeouts `>= 60s` to accommodate the `25s` WebSocket heartbeat.

