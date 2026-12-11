import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_PAYLOAD_BYTES } from '@motion-arcade/protocol';
import { RoomStore, type RoomStoreOptions, type TransportSocket } from './roomStore.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

export interface RelayServerOptions extends RoomStoreOptions {
  port?: number;
  hostDistDir?: string;
  controllerDistDir?: string;
  hostDevOrigin?: string;
  controllerDevOrigin?: string;
  heartbeatIntervalMs?: number;
  publicOrigin?: string;
  trustProxy?: boolean;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  tlsCert?: string | Buffer;
  tlsKey?: string | Buffer;
}

export interface NetworkInfoSnapshot {
  protocol: 'http' | 'https';
  tlsEnabled: boolean;
  requestOrigin: string;
  isLocalhost: boolean;
  isHttps: boolean;
  publicOrigin: string | null;
  lanOrigins: string[];
}

export interface RelayServerHandle {
  server: http.Server | https.Server;
  wss: WebSocketServer;
  store: RoomStore;
  port: number;
  protocol: 'http' | 'https';
  lanOrigins: string[];
  publicOrigin: string | null;
  close(): Promise<void>;
}

function defaultDistPath(appName: 'host' | 'controller'): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..', appName, 'dist');
}

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

export function normalizeHttpOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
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

export function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.localhost')
  );
}

export function getLanOrigins(protocol: 'http' | 'https', port: number): string[] {
  const interfaces = os.networkInterfaces();
  const origins = new Set<string>();
  const isDefaultPort =
    (protocol === 'http' && port === 80) || (protocol === 'https' && port === 443);
  const portSuffix = isDefaultPort ? '' : `:${port}`;

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        origins.add(`${protocol}://${entry.address}${portSuffix}`);
      }
    }
  }
  return Array.from(origins).sort();
}

function resolveRequestOrigin(
  req: http.IncomingMessage,
  tlsEnabled: boolean,
  trustProxy: boolean,
  fallbackPort: number,
): { origin: string; protocol: 'http' | 'https'; hostname: string } {
  const forwardedProto = trustProxy
    ? String(req.headers['x-forwarded-proto'] ?? '')
        .split(',')[0]
        ?.trim()
        .toLowerCase()
    : '';
  const protocol: 'http' | 'https' =
    tlsEnabled || forwardedProto === 'https' ? 'https' : 'http';

  const forwardedHost = trustProxy
    ? String(req.headers['x-forwarded-host'] ?? '')
        .split(',')[0]
        ?.trim()
    : '';
  const rawHost = forwardedHost || req.headers.host || `localhost:${fallbackPort}`;

  try {
    const parsed = new URL(`${protocol}://${rawHost}`);
    return {
      origin: parsed.origin,
      protocol,
      hostname: parsed.hostname,
    };
  } catch {
    return {
      origin: `${protocol}://localhost:${fallbackPort}`,
      protocol,
      hostname: 'localhost',
    };
  }
}

async function serveStaticFromDir(
  distDir: string,
  relativePath: string,
  res: http.ServerResponse,
): Promise<boolean> {
  const normalized = path.posix.normalize('/' + relativePath).replace(/^\/+/, '');
  let targetPath = path.resolve(distDir, normalized || 'index.html');
  if (!targetPath.startsWith(path.resolve(distDir))) {
    return false;
  }

  let stat;
  try {
    stat = await fs.stat(targetPath);
    if (stat.isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
      stat = await fs.stat(targetPath);
    }
  } catch {
    if (path.extname(normalized) !== '') {
      return false;
    }
    targetPath = path.join(distDir, 'index.html');
    try {
      stat = await fs.stat(targetPath);
    } catch {
      return false;
    }
  }

  if (!stat.isFile()) {
    return false;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const body = await fs.readFile(targetPath);

  setSecurityHeaders(res);
  res.setHeader('Content-Type', contentType);
  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-store');
  } else if (targetPath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
  res.writeHead(200);
  res.end(body);
  return true;
}

function proxyHttpRequest(
  targetOrigin: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const upstream = new URL(req.url ?? '/', targetOrigin);
  const proxyReq = http.request(
    upstream,
    {
      method: req.method,
      headers: {
        ...req.headers,
        host: upstream.host,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Upstream dev server unavailable.');
  });
  req.pipe(proxyReq);
}

export async function startRelayServer(
  options: RelayServerOptions = {},
): Promise<RelayServerHandle> {
  const hostDistDir = options.hostDistDir ?? defaultDistPath('host');
  const controllerDistDir = options.controllerDistDir ?? defaultDistPath('controller');
  const hostDevOrigin = options.hostDevOrigin;
  const controllerDevOrigin = options.controllerDevOrigin;
  const configuredPublicOrigin = normalizeHttpOrigin(options.publicOrigin);
  const trustProxy = Boolean(options.trustProxy);
  const store = new RoomStore(options);

  let tlsCert: string | Buffer | undefined = options.tlsCert;
  let tlsKey: string | Buffer | undefined = options.tlsKey;
  if (!tlsCert && options.tlsCertPath) {
    tlsCert = await fs.readFile(options.tlsCertPath);
  }
  if (!tlsKey && options.tlsKeyPath) {
    tlsKey = await fs.readFile(options.tlsKeyPath);
  }
  const tlsEnabled = Boolean(tlsCert && tlsKey);
  const serverProtocol: 'http' | 'https' = tlsEnabled ? 'https' : 'http';

  let actualPort = options.port ?? 3000;

  const requestHandler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    if (pathname === '/health') {
      setSecurityHeaders(res);
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          protocol: serverProtocol,
          rooms: store.roomCount,
          uptimeSec: Math.round(process.uptime()),
        }),
      );
      return;
    }

    if (pathname === '/api/network-info') {
      const resolved = resolveRequestOrigin(req, tlsEnabled, trustProxy, actualPort);
      const isLocalhost = isLocalhostHostname(resolved.hostname);
      const inferredPublicOrigin =
        configuredPublicOrigin ??
        (!isLocalhost && resolved.protocol === 'https' ? resolved.origin : null);

      const snapshot: NetworkInfoSnapshot = {
        protocol: serverProtocol,
        tlsEnabled,
        requestOrigin: resolved.origin,
        isLocalhost,
        isHttps: resolved.protocol === 'https',
        publicOrigin: inferredPublicOrigin,
        lanOrigins: getLanOrigins(serverProtocol, actualPort),
      };

      setSecurityHeaders(res);
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(snapshot));
      return;
    }

    if (pathname === '/controller' || pathname.startsWith('/controller/')) {
      if (controllerDevOrigin) {
        proxyHttpRequest(controllerDevOrigin, req, res);
        return;
      }
      const subPath = pathname.slice('/controller'.length).replace(/^\/+/, '');
      const served = await serveStaticFromDir(controllerDistDir, subPath, res);
      if (served) return;
    } else {
      if (hostDevOrigin) {
        proxyHttpRequest(hostDevOrigin, req, res);
        return;
      }
      const subPath = pathname.replace(/^\/+/, '');
      const served = await serveStaticFromDir(hostDistDir, subPath, res);
      if (served) return;
    }

    setSecurityHeaders(res);
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  };

  const server = tlsEnabled
    ? https.createServer({ cert: tlsCert, key: tlsKey }, requestHandler)
    : http.createServer(requestHandler);

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES + 256,
  });

  const aliveSockets = new WeakSet<WebSocket>();
  const socketAdapters = new WeakMap<WebSocket, TransportSocket>();

  function toTransport(ws: WebSocket): TransportSocket {
    let adapter = socketAdapters.get(ws);
    if (!adapter) {
      adapter = {
        send(data: string) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(data);
          }
        },
        close(code?: number, reason?: string) {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(code, reason);
          }
        },
      };
      socketAdapters.set(ws, adapter);
    }
    return adapter;
  }

  wss.on('connection', (ws, req) => {
    aliveSockets.add(ws);
    const transport = toTransport(ws);
    const clientIp = req.socket.remoteAddress ?? 'unknown';
    store.registerConnection(transport, clientIp);

    ws.on('pong', () => {
      aliveSockets.add(ws);
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        ws.close(1003, 'Text JSON frames required');
        return;
      }
      store.handleRawMessage(transport, data.toString('utf8'));
    });

    ws.on('close', () => {
      store.handleDisconnect(transport);
    });

    ws.on('error', () => {
      store.handleDisconnect(transport);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (reqUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!aliveSockets.has(ws)) {
        ws.terminate();
        continue;
      }
      aliveSockets.delete(ws);
      ws.ping();
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 3000, '0.0.0.0', () => resolve());
  });

  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : (options.port ?? 3000);
  const lanOrigins = getLanOrigins(serverProtocol, actualPort);

  return {
    server,
    wss,
    store,
    port: actualPort,
    protocol: serverProtocol,
    lanOrigins,
    publicOrigin: configuredPublicOrigin,
    async close() {
      clearInterval(heartbeat);
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      store.dispose();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
