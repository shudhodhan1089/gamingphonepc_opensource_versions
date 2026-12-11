import { startRelayServer } from './server.js';

function detectPublicOrigin(): string | undefined {
  if (process.env.PUBLIC_ORIGIN) {
    return process.env.PUBLIC_ORIGIN;
  }
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL;
  }
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  }
  if (process.env.FLY_APP_NAME) {
    return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  }
  return undefined;
}

const port = Number(process.env.PORT ?? 3000);
const useDevProxy = process.env.DEV_PROXY === '1' || process.argv.includes('--dev-proxy');
const hostDevOrigin = useDevProxy ? 'http://127.0.0.1:5173' : undefined;
const controllerDevOrigin = useDevProxy ? 'http://127.0.0.1:5174' : undefined;
const publicOrigin = detectPublicOrigin();
const trustProxy =
  process.env.TRUST_PROXY === '1' ||
  process.env.NODE_ENV === 'production' ||
  Boolean(
    process.env.RENDER ||
      process.env.RENDER_EXTERNAL_URL ||
      process.env.RAILWAY_ENVIRONMENT ||
      process.env.FLY_APP_NAME,
  );
const tlsCertPath = process.env.TLS_CERT_PATH;
const tlsKeyPath = process.env.TLS_KEY_PATH;

const handle = await startRelayServer({
  port,
  trustProxy,
  ...(publicOrigin ? { publicOrigin } : {}),
  ...(tlsCertPath ? { tlsCertPath } : {}),
  ...(tlsKeyPath ? { tlsKeyPath } : {}),
  ...(hostDevOrigin ? { hostDevOrigin } : {}),
  ...(controllerDevOrigin ? { controllerDevOrigin } : {}),
});

const wsProto = handle.protocol === 'https' ? 'wss' : 'ws';
console.log(`[relay] Motion Arcade listening on ${handle.protocol}://localhost:${handle.port}`);
console.log(`[relay] WebSocket endpoint: ${wsProto}://localhost:${handle.port}/ws`);
if (handle.publicOrigin) {
  console.log(`[relay] Public origin for QR codes: ${handle.publicOrigin}`);
}
if (handle.lanOrigins.length > 0) {
  console.log(`[relay] Same-Wi-Fi LAN origins: ${handle.lanOrigins.join(', ')}`);
}
if (!handle.publicOrigin && handle.protocol === 'http') {
  console.log(
    '[relay] Note: Phones cannot reach "localhost". Use an HTTPS tunnel (npm run start:https) for LTE/motion sensors, or open a LAN URL on same Wi-Fi.',
  );
}

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
