// src/utils/internalNotifyServer.js
// Tiny internal HTTP server, for the programs that run beside GemiX:
//
//   POST /notify  { source: string, details: string }
//     takes error notifications from the sandbox proxy container (which cannot
//     call WhatsApp directly) and forwards them to the admin via notifyAdmin().
//   GET /health   -> { whatsapp: 'ready' | 'linking' | 'connecting' }
//     tells the emergency remote (src/remote) whether GemiX is connected to
//     WhatsApp.
//
// With GEMIX_NOTIFY_SECRET set, both want it in the x-notify-secret header.
// Binds to GEMIX_NOTIFY_BIND (loopback by default). The proxy container posts
// from inside Docker, so a deployment that wants those alerts binds this to the
// bridge gateway the container reaches as host.docker.internal.

import http from 'http';
import { createLogger  } from './logger.js';
import { notifyAdmin  } from './adminNotifier.js';
import env from '../config/env.js';

const log = createLogger('InternalNotify');

const NOTIFY_SECRET = env.GEMIX_NOTIFY_SECRET || '';

let _server = null;

/**
 * Start the server, unless it is running already.
 * @param {object} opts
 * @param {() => string} opts.whatsAppStatus - what GET /health tells of WhatsApp, asked at each request
 * @param {number} [opts.port] - replaceable in tests
 * @returns {http.Server}
 */
function startInternalNotifyServer({ whatsAppStatus, port = env.INTERNAL_SERVER_PORT }) {
  if (_server) return _server;

  _server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      if (NOTIFY_SECRET && req.headers['x-notify-secret'] !== NOTIFY_SECRET) {
        res.writeHead(403).end('forbidden');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ whatsapp: whatsAppStatus() }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/notify') {
      res.writeHead(404).end();
      return;
    }

    // Counted in bytes, not code units: the cap has to describe what was read
    // off the socket, and a multi-byte character split across chunks would
    // otherwise be decoded wrong on top of being miscounted.
    const chunks = [];
    let received = 0;
    const reply = (code, text) => {
      if (res.writableEnded || res.destroyed) return;
      try { res.writeHead(code).end(text); } catch { /* client already gone */ }
    };
    req.on('data', chunk => {
      received += chunk.length;
      if (received > 4096) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      try {
        if (NOTIFY_SECRET && req.headers['x-notify-secret'] !== NOTIFY_SECRET) {
          reply(403, 'forbidden');
          return;
        }
        const { source, details } = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (source && details) {
          log.warn(`Proxy notification: [${source}] ${details}`);
          await notifyAdmin(String(source).slice(0, 100), String(details).slice(0, 500));
        }
        reply(200, 'ok');
      } catch {
        reply(400);
      }
    });
    req.on('error', () => reply(400));
  });

  _server.listen(port, env.GEMIX_NOTIFY_BIND, () => {
    log.info(`Internal notify server listening on ${env.GEMIX_NOTIFY_BIND}:${port}`);
  });

  _server.on('error', (err) => {
    log.warn(`Internal notify server error: ${err.message}`);
  });
  return _server;
}

async function stopInternalNotifyServer() {
  const server = _server;
  _server = null;
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
  });
}

export { startInternalNotifyServer, stopInternalNotifyServer };
