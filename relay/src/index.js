/*
 * PastePort relay: a Cloudflare Worker that joins two WebSockets and passes
 * binary messages between them. Browsers use it for a direct transfer when
 * they cannot reach each other (corporate networks, mobile carriers).
 *
 * Everything the browsers send through here is already encrypted end to end
 * (AES-256-GCM with a key the relay never sees, see web/js/p2p.js). The relay
 * only pairs sockets and forwards bytes; it stores nothing.
 *
 *   GET /r/<32 hex>?role=send|recv   (WebSocket)
 *     One Durable Object per id, at most one socket per role.
 *     When both are connected each gets the text message "ready".
 *     Binary messages go to the other socket; text messages are ignored.
 *     When one side closes, the other is closed too. (A socket that drops
 *     without closing is noticed when forwarding to it fails; the browsers
 *     also send each other heartbeats.)
 */
import { DurableObject } from 'cloudflare:workers';

const PATH = /^\/r\/([0-9a-f]{32})$/;
const OTHER = { send: 'recv', recv: 'send' };

function allowedOrigin(origin, list) {
  const allowed = String(list || '').split(',').map((s) => s.trim()).filter(Boolean);
  return allowed.includes('*') || (!!origin && allowed.includes(origin));
}

function text(status, body) {
  return new Response(body + '\n', { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/') return text(200, 'PastePort relay');
    const m = PATH.exec(url.pathname);
    if (!m) return text(404, 'Not found');
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return text(426, 'Expected a WebSocket');
    const role = url.searchParams.get('role');
    if (!Object.hasOwn(OTHER, role)) return text(400, 'Bad role');
    if (!allowedOrigin(request.headers.get('Origin'), env.ALLOWED_ORIGINS)) return text(403, 'Origin not allowed');
    return env.RELAY.get(env.RELAY.idFromName(m[1])).fetch(request);
  },
};

export class Relay extends DurableObject {
  async fetch(request) {
    const role = new URL(request.url).searchParams.get('role');
    if (!Object.hasOwn(OTHER, role)) return text(400, 'Bad role');
    if (this.ctx.getWebSockets(role).length) return text(409, 'Already connected');
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [role]);
    const peer = this.ctx.getWebSockets(OTHER[role])[0];
    if (peer) {
      peer.send('ready');
      server.send('ready');
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (typeof message === 'string') return;
    const peer = this._peer(ws);
    try {
      if (!peer) throw new Error('no peer');
      peer.send(message);
    } catch (_) {
      this._closeAll();
    }
  }

  webSocketClose() {
    this._closeAll();
  }

  webSocketError() {
    this._closeAll();
  }

  _peer(ws) {
    const role = this.ctx.getTags(ws)[0];
    return OTHER[role] ? this.ctx.getWebSockets(OTHER[role])[0] || null : null;
  }

  _closeAll() {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, 'closed'); } catch (_) { /* already closed */ }
    }
  }
}
