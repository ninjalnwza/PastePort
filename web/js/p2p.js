/*
 * PastePort direct transfers.
 *
 * Files too big for the server go straight from one browser to the other over
 * a WebRTC data channel. The room's realtime channel only carries the
 * handshake (offers, SDP, ICE candidates), encrypted with the room key like
 * everything else. File bytes never touch Supabase; WebRTC encrypts them in
 * transit (DTLS). When no direct path exists the connection can go through a
 * TURN relay, if one is configured (see api/turn.js).
 *
 * If the browsers still cannot connect, and the site has a relay (relayUrl in
 * config.js, the Worker in relay/), both switch to it: see RelayChannel. The
 * receiver picks the relay id and key for every session and sends them with
 * `accept`; either side switches when the direct attempt fails, the receiver
 * also when it has not connected within DIRECT_WAIT, and tells the other side
 * with `relay`. Once the relay worked for a file, reconnects go straight to it.
 * A page opened before the relay (or before a change to it) can't use it; then
 * both sides say which device to reload (stale, see staleSide).
 *
 * Signals (always carry `from` = tab id, optionally `to`):
 *   query                              a tab joined: re-announce open offers to me
 *   offer    {x, v, dev, n, name, size, mime, rl}
 *                                      v: P2P_VERSION, rl: the sender's relay URL, if any
 *   withdraw {x, why}                  sender stopped offering x (done|cancel|error)
 *   gone     {x}                       reply to accept: x is no longer offered
 *   bye                                this tab is closing
 *   accept   {x, v, dev, n, s, rl, r, k, ro}
 *                                      receiver wants x over a new session s;
 *                                      rl: the receiver's relay URL, r, k: relay id
 *                                      and key (when both have the same relay),
 *                                      ro: use only the relay
 *   relay    {x, s}                    switch session s to the relay now
 *   decline  {x, dev, n}
 *   cancel   {x, why}                  receiver stopped (cancel|failed)
 *   saved    {x}                       receiver has the whole file
 *   sdp      {x, s, sdp}, ice {x, s, c}
 * Data channel "file" (or the relay): receiver sends start{off}, ack{n}, saved,
 * cancel, error{m}; sender sends binary chunks, end{size}, cancel.
 */
(function (root) {
  'use strict';

  const C = root.ClipCrypto;
  const B = root.ClipBackend;

  const MSG_SIZE = 64 * 1024;              // data channel message size
  const READ_SIZE = 1024 * 1024;           // file read size
  const HIGH_WATER = 4 * 1024 * 1024;      // pause sending above this bufferedAmount
  const LOW_WATER = 1024 * 1024;
  const ACK_WINDOW = 16 * 1024 * 1024;     // max bytes sent beyond what the receiver saved
  const WRITE_BATCH = 1024 * 1024;         // receiver write size
  const FLUSH_MS = 250;
  const SETUP_TIMEOUT = 30000;
  const DISCONNECT_GRACE = 12000;
  const RECONNECT_WAIT = 90000;            // sender waits this long for a receiver to come back
  const SIGNAL_WAIT = 15000;
  const LINGER_MS = 30000;
  const MEMORY_LIMIT = 1024 * 1024 * 1024; // in-memory fallback cap
  const STORE_DIR = 'pasteport-transfers';
  const STORE_MARGIN = 16 * 1024 * 1024;   // spare browser storage wanted on top of the file
  const WORKER_URL = (() => {
    try {
      const s = root.document && root.document.currentScript;
      if (s && s.src) return new URL('opfs-worker.js', s.src).href;
    } catch (_) {}
    return 'js/opfs-worker.js';
  })();
  const ICE_TTL = 10 * 60 * 1000;
  const DEFAULT_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const RETRY_DELAYS = [1000, 3000, 6000, 10000, 15000];
  const DIRECT_WAIT = 10000;               // receiver: use the relay if not connected directly by then
  const RELAY_MSG = 128 * 1024;            // relay message size
  const RELAY_BEAT = 25000;                // heartbeat to the other browser
  const RELAY_QUIET = 120000;              // give up on a peer silent this long (background tabs may tick once a minute)
  const RELAY_ID = /^[0-9a-f]{32}$/;
  const RELAY_KEY = /^[A-Za-z0-9+/]{43}=$/; // 32 bytes, base64
  // Signal protocol version. Pages before the relay sent no `v` (0); the first
  // relay version sent none either, but `rl` in offers and `r`, `k` in accepts (1).
  const P2P_VERSION = 2;

  const SENDING = new Set(['connecting', 'sending', 'reconnecting']);
  const RECEIVING = new Set(['connecting', 'receiving', 'reconnecting']);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomHex = (n) => B.randomHex(n);

  function errText(e) {
    if (e && e.name === 'QuotaExceededError') return 'not enough disk space';
    if (e && e.name === 'NotAllowedError') return 'permission denied';
    return String((e && e.message) || e || 'unknown error');
  }

  function supported() {
    return typeof root.RTCPeerConnection === 'function';
  }

  function hasPicker() {
    return typeof root.showSaveFilePicker === 'function' && root.isSecureContext !== false;
  }

  /** A file name that is safe to save on Windows, macOS and Linux. */
  function safeFileName(name) {
    let s = String(name == null ? '' : name)
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
      .replace(/^[\s.]+|[\s.]+$/g, '');
    if (s.length > 150) {
      const dot = s.lastIndexOf('.');
      const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
      s = s.slice(0, 150 - ext.length) + ext;
    }
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(s)) s = 'file-' + s;
    return s || 'download';
  }

  // ---------------------------------------------------------------------------
  // ICE servers: api/turn returns STUN, plus TURN credentials when configured.
  // ---------------------------------------------------------------------------
  let iceCache = null;

  function iceServers(cfg) {
    if (cfg && Array.isArray(cfg.iceServers)) return Promise.resolve(cfg.iceServers);
    const c = iceCache;
    if (c && (c.pending || (c.ok && Date.now() - c.at < ICE_TTL))) return c.promise;
    const entry = { at: Date.now(), pending: true, ok: false, promise: null };
    iceCache = entry;
    entry.promise = (async () => {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), 5000) : null;
      try {
        const res = await fetch('api/turn', { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const body = await res.json();
        const list = body && body.iceServers;
        if (!Array.isArray(list) || !list.length) throw new Error('no ICE servers');
        entry.ok = true;
        entry.at = Date.now();
        return list;
      } catch (_) {
        return DEFAULT_ICE;
      } finally {
        clearTimeout(timer);
        entry.pending = false;
      }
    })();
    return entry.promise;
  }

  // ---------------------------------------------------------------------------
  // Relay: when the browsers cannot connect directly, both open a WebSocket to
  // the site's relay (relay/ in the repo), which passes messages between them.
  // RelayChannel stands in for the data channel. Every message is encrypted
  // with AES-256-GCM under a key the receiver makes for the session and sends
  // inside the room-encrypted `accept`, so the relay sees only ciphertext,
  // sizes and timing.
  //   IV        = direction (1 send->recv, 2 recv->send), 0, 0, 0, 8-byte message counter
  //   plaintext = type (0 bytes, 1 JSON text, 2 heartbeat) + payload
  // ---------------------------------------------------------------------------
  /** The relay URL from config.js (ws: or wss:, no trailing slash), or '' without one. */
  function relayBase(cfg) {
    const raw = cfg && cfg.relayUrl;
    if (typeof raw !== 'string' || !raw || typeof root.WebSocket !== 'function') return '';
    if (!(root.crypto && root.crypto.subtle)) return '';
    try {
      const u = new URL(raw);
      if ((u.protocol !== 'wss:' && u.protocol !== 'ws:') || u.search || u.hash || u.username || u.password) return '';
      return u.href.replace(/\/+$/, '');
    } catch (_) {
      return '';
    }
  }

  /** The signal protocol version of the tab that sent `m`; `relay`: m shows it has the relay. */
  function peerVersion(m, relay) {
    return Number.isSafeInteger(m.v) && m.v > 0 ? m.v : relay ? 1 : 0;
  }

  /**
   * Why a transfer can't use the relay, when this tab's relay URL (`mine`) and
   * the other tab's (`theirs`, '' for none) differ: the side with the older
   * PastePort ('peer' or 'self'), or 'both' when that can't be told. '' when
   * they match (the relay can be used, or neither side has one).
   */
  function staleSide(mine, theirs, v) {
    if (mine === theirs) return '';
    if (v !== P2P_VERSION) return v < P2P_VERSION ? 'peer' : 'self';
    return !mine ? 'self' : !theirs ? 'peer' : 'both';
  }

  const textEnc = new TextEncoder();
  const textDec = new TextDecoder();

  class RelayChannel {
    constructor(base, info, role) {
      this.label = 'file';
      this.binaryType = 'arraybuffer';
      this.readyState = 'connecting';  // open once the relay says both sides are there
      this.bufferedAmountLowThreshold = 0;
      this.onopen = this.onmessage = this.onclose = this.onbufferedamountlow = null;
      this._dirOut = role === 'send' ? 1 : 2;
      this._dirIn = role === 'send' ? 2 : 1;
      this._nOut = 0;
      this._nIn = 0;
      this._queued = 0;                // bytes still being encrypted
      this._sendChain = Promise.resolve();
      this._recvChain = Promise.resolve();
      this._lowTimer = null;
      this._lastIn = Date.now();
      this._ws = null;
      this._key = root.crypto.subtle.importKey('raw', C.base64ToBytes(info.k), 'AES-GCM', false, ['encrypt', 'decrypt']);
      this._key.catch(() => this._close());
      try {
        const ws = new root.WebSocket(base + '/r/' + info.r + '?role=' + role);
        ws.binaryType = 'arraybuffer';
        ws.onmessage = (e) => this._onWs(e.data);
        ws.onclose = () => this._close();
        this._ws = ws;
      } catch (e) {
        console.warn('PastePort relay:', e);
        setTimeout(() => this._close(), 0);
      }
      this._beatTimer = setInterval(() => this._tick(), RELAY_BEAT);
    }

    get bufferedAmount() {
      return this._queued + (this._ws ? this._ws.bufferedAmount : 0);
    }

    send(data) {
      if (this.readyState !== 'open') throw new DOMException('The relay is not open', 'InvalidStateError');
      if (typeof data === 'string') this._post(1, textEnc.encode(data));
      else if (data instanceof ArrayBuffer) this._post(0, new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) this._post(0, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      else throw new TypeError('Cannot send this through the relay');
    }

    _post(type, body) {
      const pt = new Uint8Array(body.length + 1);
      pt[0] = type;
      pt.set(body, 1);
      const iv = this._iv(this._dirOut, this._nOut++);
      const size = pt.length;
      this._queued += size;
      const ct = this._key.then((k) => root.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, pt));
      ct.catch(() => {});
      // Encrypt in parallel, send in order. The chain never rejects.
      this._sendChain = this._sendChain.then(() => ct).then((buf) => {
        this._queued -= size;
        if (this.readyState !== 'open') return;
        try { this._ws.send(buf); } catch (_) { this._close(); }
      }, () => {
        this._queued -= size;
        this._close();
      });
      this._watchLow();
    }

    /** Like RTCDataChannel.close(): no close event for the side that closes. */
    close() {
      this._shutdown();
    }

    _iv(dir, n) {
      const iv = new Uint8Array(12);
      const v = new DataView(iv.buffer);
      v.setUint8(0, dir);
      v.setUint32(4, Math.floor(n / 0x100000000));
      v.setUint32(8, n >>> 0);
      return iv;
    }

    _onWs(data) {
      if (this.readyState === 'closed') return;
      if (typeof data === 'string') {
        if (data === 'ready') {
          this._lastIn = Date.now();
          this._open();
        }
        return;
      }
      if (!(data instanceof ArrayBuffer)) return;
      this._lastIn = Date.now();
      this._open();
      const iv = this._iv(this._dirIn, this._nIn++);
      const pt = this._key.then((k) => root.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, data));
      pt.catch(() => {});
      // Decrypt in parallel, deliver in order. A message that fails to decrypt ends the channel.
      this._recvChain = this._recvChain.then(() => pt).then((buf) => this._deliver(buf), () => this._close());
    }

    _open() {
      if (this.readyState !== 'connecting') return;
      this.readyState = 'open';
      if (this.onopen) {
        try { this.onopen(); } catch (e) { console.error(e); }
      }
    }

    _deliver(buf) {
      if (this.readyState !== 'open') return;
      const type = buf.byteLength ? new Uint8Array(buf, 0, 1)[0] : -1;
      let data;
      if (type === 2) return;
      if (type === 0) data = new Uint8Array(buf, 1);
      else if (type === 1) data = textDec.decode(new Uint8Array(buf, 1));
      else { this._close(); return; }
      if (this.onmessage) {
        try { this.onmessage({ data }); } catch (e) { console.error(e); }
      }
    }

    /** Fires onbufferedamountlow once the buffer drains (WebSockets have no event for it). */
    _watchLow() {
      if (this._lowTimer || this.bufferedAmount <= this.bufferedAmountLowThreshold) return;
      this._lowTimer = setInterval(() => {
        if (this.readyState === 'open' && this.bufferedAmount > this.bufferedAmountLowThreshold) return;
        clearInterval(this._lowTimer);
        this._lowTimer = null;
        if (this.readyState === 'open' && this.onbufferedamountlow) this.onbufferedamountlow();
      }, 25);
    }

    /**
     * Heartbeat through the relay to the other browser, which keeps the socket
     * busy for proxies and shows that the peer is still there: the relay may
     * not notice when a socket drops without closing.
     */
    _tick() {
      if (this.readyState === 'closed') return;
      if (Date.now() - this._lastIn > RELAY_QUIET) { this._close(); return; }
      if (this.readyState === 'open') this._post(2, new Uint8Array(0));
    }

    _close() {
      if (this.readyState === 'closed') return;
      this._shutdown();
      if (this.onclose) {
        try { this.onclose(); } catch (e) { console.error(e); }
      }
    }

    _shutdown() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      clearInterval(this._beatTimer);
      clearInterval(this._lowTimer);
      this._lowTimer = null;
      const ws = this._ws;
      this._ws = null;
      if (ws) {
        ws.onmessage = ws.onclose = null;
        try { ws.close(1000); } catch (_) {}
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  /** Transfer speed over the last few seconds. */
  class Meter {
    constructor() { this.samples = []; }
    reset() { this.samples = []; }
    add(bytes) {
      const now = Date.now();
      const s = this.samples;
      if (s.length && now - s[s.length - 1].t < 100) return;
      s.push({ t: now, b: bytes });
      while (s.length > 2 && now - s[0].t > 5000) s.shift();
    }
    rate() {
      const s = this.samples;
      if (s.length < 2) return 0;
      const a = s[0];
      const z = s[s.length - 1];
      if (Date.now() - z.t > 3000) return 0;
      const dt = (z.t - a.t) / 1000;
      return dt > 0 ? Math.max(0, (z.b - a.b) / dt) : 0;
    }
  }

  /** Base for Outgoing and Incoming: throttled 'update' events. */
  class Transfer extends B.Emitter {
    constructor(hub) {
      super();
      this.hub = hub;
      this._shown = null;
      this._shownAt = 0;
      this._updTimer = null;
    }

    _key() { return this.state; }

    _update(force) {
      const now = Date.now();
      const key = this._key();
      if (force || key !== this._shown || now - this._shownAt >= 250) {
        clearTimeout(this._updTimer);
        this._updTimer = null;
        this._shown = key;
        this._shownAt = now;
        this.emit('update', this);
      } else if (!this._updTimer) {
        this._updTimer = setTimeout(() => { this._updTimer = null; this._update(true); }, 250 - (now - this._shownAt));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Session: one RTCPeerConnection + data channel between two tabs.
  // ---------------------------------------------------------------------------
  class Session {
    constructor(hub, id, peerTab, x, relayInfo) {
      this.hub = hub;
      this.id = id;
      this.peerTab = peerTab;
      this.x = x;
      this.pc = null;
      this.dc = null;
      this.ready = false;        // remote description set
      this.live = false;         // data is flowing
      this.dead = false;
      this.relay = false;        // switched to the relay
      this.relayInfo = relayInfo && hub.relayUrl ? relayInfo : null;  // {r, k} from accept
      this._chain = Promise.resolve();
      this._iceIn = [];
      this._iceOut = [];
      this._iceTimer = null;
      this._graceTimer = null;
      this._directTimer = null;
      hub.sessions.set(id, this);
      this._setupTimer = setTimeout(() => this._setupExpired(), SETUP_TIMEOUT);
    }

    fail() {}
    _killed() {}
    _wire() {}

    _run(fn) {
      this._chain = this._chain.then(() => (this.dead || this.relay ? null : fn())).catch((e) => {
        if (this.dead || this.relay) return;
        console.warn('PastePort direct transfer:', e);
        if (!this.live && this.useRelay(true)) return;
        this.fail('Could not connect');
      });
    }

    queue(m) {
      this._run(() => (m.t === 'sdp' ? this.onSdp(m.sdp) : this.onIce(m.c)));
    }

    async createPc() {
      const servers = await iceServers(this.hub.cfg);
      if (this.dead || this.relay) return null;
      const pc = new RTCPeerConnection({ iceServers: servers });
      this.pc = pc;
      pc.onicecandidate = (e) => this._localIce(e.candidate);
      pc.onconnectionstatechange = () => this._watch();
      pc.oniceconnectionstatechange = () => this._watch();
      return pc;
    }

    _localIce(c) {
      if (this.dead) return;
      if (c && c.candidate) {
        this._iceOut.push(typeof c.toJSON === 'function' ? c.toJSON()
          : { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
        if (!this._iceTimer) this._iceTimer = setTimeout(() => this._sendIce(), 150);
      } else if (!c) {
        this._sendIce();
      }
    }

    _sendIce() {
      clearTimeout(this._iceTimer);
      this._iceTimer = null;
      if (this.dead || this.relay || !this._iceOut.length) return;
      const c = this._iceOut;
      this._iceOut = [];
      this.hub._post({ t: 'ice', x: this.x, s: this.id, to: this.peerTab, c });
    }

    onIce(list) {
      if (!Array.isArray(list)) return;
      for (const c of list.slice(0, 50)) {
        if (c && typeof c.candidate === 'string') this._iceIn.push(c);
      }
      if (this.ready) this._drainIce();
    }

    _drainIce() {
      const list = this._iceIn;
      this._iceIn = [];
      for (const c of list) this.pc.addIceCandidate(c).catch(() => {});
    }

    _watch() {
      if (this.dead || this.relay || !this.pc) return;
      const st = this.pc.connectionState || this.pc.iceConnectionState;
      if (st === 'failed' || st === 'closed') {
        if (!this.live && this.useRelay(true)) return;
        this.fail(this.live ? 'Connection lost' : 'Could not connect');
      } else if (st === 'disconnected') {
        if (!this._graceTimer) {
          this._graceTimer = setTimeout(() => {
            this._graceTimer = null;
            if (!this.live && this.useRelay(true)) return;
            this.fail('Connection lost');
          }, DISCONNECT_GRACE);
        }
      } else if (st === 'connected' || st === 'completed') {
        clearTimeout(this._graceTimer);
        this._graceTimer = null;
      }
    }

    _setupExpired() {
      if (this.dead || this.live) return;
      if (this.useRelay(true)) return;
      this.fail('Could not connect');
    }

    /** The data channel (or relay) closed. */
    _closed() {
      if (this.dead) return;
      if (this.live) { this.fail('Connection lost'); return; }
      if (this.useRelay(true)) return;
      this.fail(this.relay ? 'Could not connect' : 'Connection lost');
    }

    /**
     * Give up on the direct connection and use the relay instead. Only before
     * data flows; `tell` lets the other side know. Returns false if it can't.
     */
    useRelay(tell) {
      if (this.dead || this.relay || this.live || !this.relayInfo) return false;
      this.relay = true;
      clearTimeout(this._graceTimer);
      clearTimeout(this._iceTimer);
      clearTimeout(this._directTimer);
      this._graceTimer = this._iceTimer = this._directTimer = null;
      this._iceIn = [];
      this._iceOut = [];
      closeChannel(this.dc);
      closePc(this.pc);
      this.dc = null;
      this.pc = null;
      if (tell) this.hub._post({ t: 'relay', x: this.x, s: this.id, to: this.peerTab });
      clearTimeout(this._setupTimer);
      this._setupTimer = setTimeout(() => this._setupExpired(), SETUP_TIMEOUT);
      this._wire(new RelayChannel(this.hub.relayUrl, this.relayInfo, this.role));
      return true;
    }

    sendCtl(obj) {
      const dc = this.dc;
      if (this.dead || !dc || dc.readyState !== 'open') return false;
      try { dc.send(JSON.stringify(obj)); return true; } catch (_) { return false; }
    }

    kill() {
      if (this.dead) return;
      this.dead = true;
      clearTimeout(this._setupTimer);
      clearTimeout(this._graceTimer);
      clearTimeout(this._iceTimer);
      clearTimeout(this._directTimer);
      if (this.hub.sessions.get(this.id) === this) this.hub.sessions.delete(this.id);
      closeChannel(this.dc);
      closePc(this.pc);
      this._killed();
    }
  }

  /** Detach and close a data channel (or RelayChannel) without hearing back from it. */
  function closeChannel(dc) {
    if (!dc) return;
    dc.onopen = dc.onmessage = dc.onclose = dc.onbufferedamountlow = null;
    try { dc.close(); } catch (_) {}
  }

  function closePc(pc) {
    if (!pc) return;
    pc.onicecandidate = pc.onconnectionstatechange = pc.oniceconnectionstatechange = pc.ondatachannel = null;
    try { pc.close(); } catch (_) {}
  }

  /** Sender side: offers a data channel and pumps the file through it. */
  class SendSession extends Session {
    constructor(out, rec, id, relayInfo) {
      super(out.hub, id, rec.tab, out.id, relayInfo);
      this.out = out;
      this.rec = rec;
      this.role = 'send';
      this.pos = 0;              // next byte to send
      this.acked = 0;            // bytes the receiver has saved
      this._wake = null;
    }

    fail(msg) { if (!this.dead) this.out._sessionFailed(this, msg); }
    _killed() { this._wakeUp(); }

    start() {
      this._run(async () => {
        const pc = await this.createPc();
        if (!pc || this.relay) return;
        this._wire(pc.createDataChannel('file', { ordered: true }));
        const offer = await pc.createOffer();
        if (this.dead || this.relay) return;
        await pc.setLocalDescription(offer);
        if (this.dead || this.relay) return;
        const d = pc.localDescription;
        this.hub._post({ t: 'sdp', x: this.x, s: this.id, to: this.peerTab, sdp: { type: d.type, sdp: d.sdp } });
      });
    }

    _wire(dc) {
      this.dc = dc;
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = LOW_WATER;
      dc.onbufferedamountlow = () => this._wakeUp();
      dc.onmessage = (e) => this._onMessage(e.data);
      dc.onclose = () => this._closed();
    }

    async onSdp(sdp) {
      if (!this.pc || this.ready || !sdp || sdp.type !== 'answer' || typeof sdp.sdp !== 'string') return;
      await this.pc.setRemoteDescription({ type: 'answer', sdp: sdp.sdp });
      if (this.dead || this.relay) return;
      this.ready = true;
      this._drainIce();
    }

    _onMessage(data) {
      if (this.dead || typeof data !== 'string') return;
      let m;
      try { m = JSON.parse(data); } catch (_) { return; }
      if (!m || typeof m !== 'object') return;
      const size = this.out.size;
      if (m.t === 'start') {
        if (!this.live && Number.isSafeInteger(m.off) && m.off >= 0 && m.off <= size) this._start(m.off);
      } else if (m.t === 'ack') {
        if (Number.isSafeInteger(m.n) && m.n >= this.acked && m.n <= size) {
          this.acked = m.n;
          this.rec.bytes = m.n;
          this.rec.meter.add(m.n);
          this.out._update();
          this._wakeUp();
        }
      } else if (m.t === 'saved') {
        this.out._onSaved(this.rec);
      } else if (m.t === 'cancel') {
        this.out._recvStopped(this.rec, 'cancel');
      } else if (m.t === 'error') {
        this.out._recvStopped(this.rec, 'failed', typeof m.m === 'string' ? m.m.slice(0, 200) : '');
      }
    }

    _start(off) {
      this.live = true;
      clearTimeout(this._setupTimer);
      this.pos = this.acked = off;
      const rec = this.rec;
      rec.everConnected = true;
      rec.via = this.relay ? 'relay' : 'direct';
      rec.bytes = off;
      rec.meter.reset();
      rec.meter.add(off);
      rec.state = 'sending';
      rec.error = null;
      clearTimeout(rec.waitTimer);
      rec.waitTimer = null;
      this.out._update();
      this._pump().catch((e) => {
        console.warn('PastePort direct transfer:', e);
        this.fail('Connection lost');
      });
    }

    _msgSize() {
      if (this.relay) return RELAY_MSG;
      const max = this.pc && this.pc.sctp && this.pc.sctp.maxMessageSize;
      if (typeof max !== 'number' || !(max > 0)) return 16 * 1024;
      return Math.min(MSG_SIZE, max);
    }

    async _pump() {
      const file = this.out.file;
      const size = this.out.size;
      const msg = this._msgSize();
      const read = (at) => {
        const p = file.slice(at, Math.min(size, at + READ_SIZE)).arrayBuffer();
        p.catch(() => {});
        return p;
      };
      let next = null;
      while (!this.dead && this.pos < size) {
        let buf;
        try {
          buf = await (next || read(this.pos));
        } catch (e) {
          if (!this.dead) this.out._readError(e);
          return;
        }
        next = null;
        if (this.dead) return;
        if (!buf.byteLength) { this.out._readError(); return; }
        const end = this.pos + buf.byteLength;
        if (end < size) next = read(end);
        for (let i = 0; i < buf.byteLength; i += msg) {
          while (!this.dead && (this.dc.bufferedAmount > HIGH_WATER || this.pos - this.acked > ACK_WINDOW)) {
            await this._waitDrain();
          }
          if (this.dead) return;
          if (this.dc.readyState !== 'open') { this.fail('Connection lost'); return; }
          const len = Math.min(msg, buf.byteLength - i);
          try {
            this.dc.send(new Uint8Array(buf, i, len));
          } catch (_) {
            this.fail('Connection lost');
            return;
          }
          this.pos += len;
        }
      }
      if (!this.dead) this.sendCtl({ t: 'end', size });
    }

    _waitDrain() {
      return new Promise((resolve) => {
        let t = null;
        const done = () => {
          clearTimeout(t);
          if (this._wake === done) this._wake = null;
          resolve();
        };
        t = setTimeout(done, 500);
        this._wake = done;
      });
    }

    _wakeUp() {
      const w = this._wake;
      this._wake = null;
      if (w) w();
    }
  }

  /** Receiver side: answers, receives chunks and writes them to the sink. */
  class RecvSession extends Session {
    constructor(inc, id, relayInfo) {
      super(inc.hub, id, inc.from, inc.id, relayInfo);
      this.inc = inc;
      this.role = 'recv';
      this.sink = inc.sink;
      this.pos = 0;              // bytes received (written or batched)
      this.batch = [];
      this.batchBytes = 0;
      this.ended = false;
      this.progressed = false;
      this._lastFlush = 0;
      if (this.relayInfo) {
        const wait = Number.isFinite(this.hub.cfg.directWait) ? this.hub.cfg.directWait : DIRECT_WAIT;
        this._directTimer = setTimeout(() => {
          this._directTimer = null;
          if (!this.live) this.useRelay(true);
        }, wait);
      }
    }

    fail(msg) { if (!this.dead) this.inc._sessionFailed(this, msg); }

    async onSdp(sdp) {
      if (this.pc || !sdp || sdp.type !== 'offer' || typeof sdp.sdp !== 'string') return;
      const pc = await this.createPc();
      if (!pc || this.relay) return;
      pc.ondatachannel = (e) => this._attach(e.channel);
      await pc.setRemoteDescription({ type: 'offer', sdp: sdp.sdp });
      if (this.dead || this.relay) return;
      this.ready = true;
      this._drainIce();
      const answer = await pc.createAnswer();
      if (this.dead || this.relay) return;
      await pc.setLocalDescription(answer);
      if (this.dead || this.relay) return;
      const d = pc.localDescription;
      this.hub._post({ t: 'sdp', x: this.x, s: this.id, to: this.peerTab, sdp: { type: d.type, sdp: d.sdp } });
    }

    _wire(ch) {
      this.inc.relayTried = true;
      this._attach(ch);
    }

    _attach(dc) {
      if (this.dead || this.dc || dc.label !== 'file') return;
      this.dc = dc;
      dc.binaryType = 'arraybuffer';
      dc.onmessage = (e) => this._onMessage(e.data);
      dc.onclose = () => this._closed();
      if (dc.readyState === 'open') this._onOpen();
      else dc.onopen = () => this._onOpen();
    }

    _onOpen() {
      if (this.dead || this.live) return;
      this.live = true;
      clearTimeout(this._setupTimer);
      clearTimeout(this._directTimer);
      this._directTimer = null;
      const inc = this.inc;
      inc.everConnected = true;
      inc.via = this.relay ? 'relay' : 'direct';
      if (this.relay) inc.relayWorked = true;
      this.pos = this.sink.written;
      this._lastFlush = Date.now();
      inc.bytes = this.pos;
      inc.meter.reset();
      inc.meter.add(this.pos);
      inc.state = 'receiving';
      inc.error = null;
      inc._update();
      inc.hub._busyCheck();
      this.sendCtl({ t: 'start', off: this.pos });
    }

    _onMessage(data) {
      if (this.dead) return;
      if (typeof data === 'string') {
        let m;
        try { m = JSON.parse(data); } catch (_) { return; }
        if (!m || typeof m !== 'object') return;
        if (m.t === 'end') this._onEnd(m);
        else if (m.t === 'cancel') this.inc._onWithdraw('cancel');
        else if (m.t === 'error') this.fail(typeof m.m === 'string' ? m.m.slice(0, 200) : 'The sender stopped');
        return;
      }
      if (!this.live || this.ended) return;
      let bytes = null;
      if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (!bytes) return;
      if (this.pos + bytes.byteLength > this.inc.size) { this.fail('Received more data than expected'); return; }
      this.batch.push(bytes);
      this.batchBytes += bytes.byteLength;
      this.pos += bytes.byteLength;
      this.progressed = true;
      if (this.batchBytes >= WRITE_BATCH || Date.now() - this._lastFlush >= FLUSH_MS) this._flush();
    }

    _onEnd(m) {
      if (!this.live || this.ended) return;
      if (this.pos !== this.inc.size || m.size !== this.inc.size) { this.fail('The transfer ended early'); return; }
      this.ended = true;
      this._flush();
      this.inc._finish(this);
    }

    /** Queue the batched bytes for writing, then ack them. Works after kill(). */
    _flush() {
      this._lastFlush = Date.now();
      if (!this.batchBytes) return;
      const parts = this.batch;
      const at = this.pos - this.batchBytes;
      this.batch = [];
      this.batchBytes = 0;
      const sink = this.sink;
      const inc = this.inc;
      inc.writeChain = inc.writeChain.then(async () => {
        if (inc.sink !== sink || sink.failed) return;
        await sink.write(at, parts.length === 1 ? parts[0] : C.concatBytes(parts));
        if (inc.sink !== sink) return;
        inc.bytes = sink.written;
        inc.meter.add(sink.written);
        inc._update();
        this.sendCtl({ t: 'ack', n: sink.written });
      }).catch((e) => inc._sinkError(sink, e));
    }
  }

  // ---------------------------------------------------------------------------
  // Outgoing: a file this tab offers to the other devices in the room.
  // ---------------------------------------------------------------------------
  const finished = (r) => r.state === 'saved' || r.state === 'declined' || r.done;

  class Outgoing extends Transfer {
    constructor(hub, file, name) {
      super(hub);
      this.id = randomHex(8);
      this.file = file;
      this.name = name || file.name || 'file';
      this.size = file.size;
      this.mime = file.type || 'application/octet-stream';
      this.state = 'open';       // open | done | cancelled
      this.error = null;
      this.removed = false;
      this.recs = new Map();     // receiver tab -> record
    }

    _key() {
      let k = this.state;
      for (const r of this.recs.values()) k += '|' + r.state;
      return k;
    }

    /** One record per receiving tab. */
    receivers() { return Array.from(this.recs.values()); }

    /** Names of devices in the room that have not answered yet. */
    waitingFor() {
      const answered = new Set();
      for (const r of this.recs.values()) if (SENDING.has(r.state) || finished(r)) answered.add(r.dev);
      return (this.hub.room.peers || []).filter((p) => !p.self && !answered.has(p.id)).map((p) => p.name);
    }

    cancel() { this._close('cancel'); }

    dismiss() {
      if (this.state === 'open') this._close('cancel');
      if (this.hub.outgoing.get(this.id) === this) this.hub.outgoing.delete(this.id);
      this.removed = true;
      this._update(true);
    }

    _announce(to) {
      if (this.state !== 'open') return;
      const room = this.hub.room;
      const m = { t: 'offer', x: this.id, v: P2P_VERSION, dev: room.deviceId, n: room.deviceName, name: this.name, size: this.size, mime: this.mime };
      if (this.hub.relayUrl) m.rl = this.hub.relayUrl;
      if (to) m.to = to;
      this.hub._post(m);
    }

    _rec(m) {
      let rec = this.recs.get(m.from);
      if (!rec) {
        rec = {
          tab: m.from, dev: '', name: 'Device', state: 'waiting', bytes: 0, error: null, via: null, stale: '',
          everConnected: false, done: false, sess: null, sid: null, waitTimer: null, meter: new Meter(),
        };
        this.recs.set(m.from, rec);
      }
      if (typeof m.dev === 'string') rec.dev = m.dev.slice(0, 64);
      if (typeof m.n === 'string' && m.n) rec.name = m.n.slice(0, 80);
      return rec;
    }

    _killRec(rec) {
      clearTimeout(rec.waitTimer);
      rec.waitTimer = null;
      if (rec.sess) {
        const s = rec.sess;
        rec.sess = null;
        s.kill();
      }
    }

    _onSignal(m) {
      if (this.state !== 'open') return;
      if (m.t === 'accept') {
        if (typeof m.s !== 'string' || !m.s || m.s.length > 64) return;
        const rec = this._rec(m);
        if (rec.sid === m.s) return;
        this._killRec(rec);
        rec.sid = m.s;
        rec.done = false;
        rec.error = null;
        rec.state = rec.everConnected ? 'reconnecting' : 'connecting';
        const relay = typeof m.r === 'string' && RELAY_ID.test(m.r) && typeof m.k === 'string' && RELAY_KEY.test(m.k)
          ? { r: m.r, k: m.k } : null;
        // With r and k the receiver uses this tab's relay; otherwise its own, if any.
        const theirs = relay ? this.hub.relayUrl : typeof m.rl === 'string' && m.rl.length <= 300 ? m.rl : '';
        rec.stale = staleSide(this.hub.relayUrl, theirs, peerVersion(m, !!relay));
        rec.sess = new SendSession(this, rec, m.s, relay);
        if (!(m.ro && rec.sess.useRelay(false))) rec.sess.start();
        this._update();
        return;
      }
      const rec = this.recs.get(m.from);
      if (m.t === 'decline') {
        if (!rec) {
          this._rec(m).state = 'declined';
        } else if (rec.state === 'failed' || rec.state === 'cancelled') {
          rec.done = true;
        } else if (rec.state !== 'saved') {
          this._killRec(rec);
          rec.state = 'declined';
        }
      } else if (!rec) {
        return;
      } else if (m.t === 'cancel') {
        this._recvStopped(rec, m.why === 'failed' ? 'failed' : 'cancel');
        return;
      } else if (m.t === 'saved') {
        this._onSaved(rec);
        return;
      }
      this._check();
      this._update();
    }

    _onSaved(rec) {
      if (rec.state === 'saved') return;
      this._killRec(rec);
      rec.state = 'saved';
      rec.bytes = this.size;
      rec.error = null;
      this._check();
      this._update();
    }

    /** The receiver stopped: it cancelled, or could not save. */
    _recvStopped(rec, why, msg) {
      if (rec.state === 'saved' || rec.state === 'declined') return;
      this._killRec(rec);
      rec.state = why === 'failed' ? 'failed' : 'cancelled';
      rec.error = why === 'failed' ? (msg || 'The other device stopped the transfer') : 'Cancelled by the other device';
      this._check();
      this._update();
    }

    _sessionFailed(sess, msg) {
      const rec = sess.rec;
      sess.kill();
      if (rec.sess !== sess) return;
      rec.sess = null;
      if (this.state !== 'open' || !SENDING.has(rec.state)) return;
      // The receiver reconnects on its own; give it a while before giving up.
      rec.state = rec.everConnected ? 'reconnecting' : 'connecting';
      clearTimeout(rec.waitTimer);
      rec.waitTimer = setTimeout(() => {
        rec.waitTimer = null;
        if (this.state !== 'open' || rec.sess || !SENDING.has(rec.state)) return;
        rec.state = 'failed';
        rec.error = msg || 'Connection lost';
        this._check();
        this._update();
      }, RECONNECT_WAIT);
      this._update();
    }

    _readError() {
      this._close('error', 'Could not read the file. Send it again.');
    }

    /** The receiving tab closed. Forget unfinished records so a reloaded tab starts clean. */
    _onBye(tab) {
      if (this.state !== 'open') return;
      const rec = this.recs.get(tab);
      if (!rec) return;
      this._killRec(rec);
      if (!finished(rec)) this.recs.delete(tab);
      this._check();
      this._update();
    }

    /** Close when every other device in the room has the file or said no. */
    _check() {
      if (this.state !== 'open') return;
      const recs = this.receivers();
      if (recs.some((r) => SENDING.has(r.state)) || !recs.some(finished)) return;
      const room = this.hub.room;
      const peers = room.peers || [];
      if (!room.realtimeJoined || !peers.some((p) => p.self)) return;
      const done = new Set(recs.filter(finished).map((r) => r.dev));
      if (peers.every((p) => p.self || done.has(p.id))) this._close('done');
    }

    _close(why, error) {
      if (this.state !== 'open') return;
      this.state = why === 'done' ? 'done' : 'cancelled';
      this.error = error || null;
      for (const rec of this.recs.values()) {
        const active = SENDING.has(rec.state);
        if (rec.sess && active) rec.sess.sendCtl({ t: 'cancel' });
        this._killRec(rec);
        if (active) rec.state = 'cancelled';
      }
      this.hub._post({ t: 'withdraw', x: this.id, why: why === 'done' ? 'done' : why === 'error' ? 'error' : 'cancel' });
      this.file = null;
      this._update(true);
      this.hub._busyCheck();
    }

    _shutdown() {
      for (const rec of this.recs.values()) this._killRec(rec);
      clearTimeout(this._updTimer);
      this.file = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Incoming: a file another tab offers to this one.
  // ---------------------------------------------------------------------------
  class Incoming extends Transfer {
    constructor(hub, m) {
      super(hub);
      this.id = m.x;
      this.from = m.from;
      this.key = m.from + ':' + m.x;
      this.dev = typeof m.dev === 'string' ? m.dev : '';
      this.sender = typeof m.n === 'string' && m.n ? m.n.slice(0, 80) : 'Device';
      this.name = safeFileName(m.name);
      this.size = m.size;
      this.mime = typeof m.mime === 'string' && m.mime.length < 200 ? m.mime : 'application/octet-stream';
      // offered | connecting | receiving | reconnecting | saving | saved | failed | cancelled | gone
      // (and, once removed: declined | withdrawn | dismissed)
      this.state = 'offered';
      this.bytes = 0;
      this.error = null;
      this.result = null;        // 'file' (saved where the user chose) | 'download'
      this.savedName = null;
      this.blob = null;          // set when the browser still has to download it
      this.canResume = false;
      this.everConnected = false;
      this.via = null;           // 'direct' | 'relay' once connected
      this.rl = typeof m.rl === 'string' && m.rl.length <= 300 ? m.rl : '';  // the sender's relay
      this.stale = staleSide(hub.relayUrl, this.rl, peerVersion(m, !!this.rl));  // see staleSide
      this.relayTried = false;
      this.relayWorked = false;  // reconnect straight through the relay
      this.sink = null;
      this.sess = null;
      this.failures = 0;
      this.writeChain = Promise.resolve();
      this.meter = new Meter();
      this.closed = false;
      this._token = 0;
      this._retryTimer = null;
      this._lingerTimer = null;
    }

    get active() { return RECEIVING.has(this.state) || this.state === 'saving'; }

    /** Start receiving into `sink` (from openSink). Returns false if the offer is gone. */
    accept(sink) {
      if (this.closed || !(this.state === 'offered' || this.state === 'failed')) {
        if (sink) sink.abort();
        return false;
      }
      if (this.sink !== sink) this._dropSink();
      this.sink = sink;
      this.bytes = sink.written;
      this.error = null;
      this.failures = 0;
      this.canResume = false;
      this.result = null;
      this.blob = null;
      this.relayTried = this.relayWorked = false;
      this._connect();
      return true;
    }

    /** Resume a stopped transfer into the same file. */
    retry() {
      if (this.closed || this.state !== 'failed' || !this.canResume || !this.sink || this.sink.failed) return false;
      this.failures = 0;
      this.error = null;
      this.relayTried = this.relayWorked = false;
      this._connect();
      return true;
    }

    cancel() {
      if (this.closed || !RECEIVING.has(this.state)) return;
      const sess = this.sess;
      if (sess) sess.sendCtl({ t: 'cancel' });
      this.hub._post({ t: 'cancel', x: this.id, to: this.from, why: 'cancel' });
      this._stopSession(true);
      this.error = 'Cancelled';
      this.canResume = !!this.sink && !this.sink.failed;
      this.state = 'failed';
      this._update();
      this.hub._busyCheck();
    }

    decline() {
      if (this.closed || this.state !== 'offered') return;
      this._postDecline();
      this._end('declined');
    }

    dismiss() {
      if (this.closed || this.active) return;
      if (this.state === 'offered') { this.decline(); return; }
      if (this.state === 'failed' || this.state === 'cancelled' || this.state === 'gone') this._postDecline();
      if (this.state === 'saved') {
        const sink = this.sink;
        this.sink = null;
        if (sink) sink.discard();
      } else {
        this._dropSink();
      }
      this._end('dismissed');
    }

    _postDecline() {
      const room = this.hub.room;
      this.hub._post({ t: 'decline', x: this.id, to: this.from, dev: room.deviceId, n: room.deviceName });
    }

    async _connect() {
      const token = ++this._token;
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
      if (this.sess) { this.sess.kill(); this.sess = null; }
      this.state = this.everConnected ? 'reconnecting' : 'connecting';
      this._update();
      this.hub._busyCheck();
      try { await this.writeChain; } catch (_) {}
      if (token !== this._token || this.closed || this.hub.closed) return;
      // Relay id and key for this session, when the sender uses the same relay.
      const relay = this.rl && this.rl === this.hub.relayUrl
        ? { r: randomHex(16), k: C.bytesToBase64(root.crypto.getRandomValues(new Uint8Array(32))) } : null;
      const sess = new RecvSession(this, randomHex(8), relay);
      this.sess = sess;
      const room = this.hub.room;
      const m = { t: 'accept', x: this.id, to: this.from, v: P2P_VERSION, dev: room.deviceId, n: room.deviceName, s: sess.id };
      if (this.hub.relayUrl) m.rl = this.hub.relayUrl;
      const relayOnly = !!relay && this.relayWorked;
      if (relay) Object.assign(m, { r: relay.r, k: relay.k }, relayOnly ? { ro: 1 } : {});
      this.hub._post(m);
      if (relayOnly) sess.useRelay(false);
    }

    /** Kill the current session, keeping what it already received. */
    _stopSession(flush) {
      this._token++;
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
      const sess = this.sess;
      this.sess = null;
      if (sess) {
        if (flush) sess._flush();
        sess.kill();
      }
    }

    _sessionFailed(sess, msg) {
      if (sess !== this.sess) { sess.kill(); return; }
      this._stopSession(true);
      if (this.closed || !RECEIVING.has(this.state)) return;
      this.failures = sess.progressed ? 1 : this.failures + 1;
      if (this.failures >= (this.everConnected ? 5 : 2)) { this._giveUp(msg); return; }
      const token = this._token;
      this.state = this.everConnected ? 'reconnecting' : 'connecting';
      this.error = msg || null;
      this._update();
      const delay = RETRY_DELAYS[Math.min(this.failures, RETRY_DELAYS.length) - 1];
      this.writeChain.then(() => {
        if (token !== this._token || this.closed) return;
        this._retryTimer = setTimeout(() => {
          this._retryTimer = null;
          if (token === this._token && !this.closed) this._connect();
        }, delay);
      });
    }

    _giveUp(msg) {
      this._stopSession(true);
      this.error = msg || 'Connection lost';
      this.canResume = !!this.sink && !this.sink.failed;
      this.state = 'failed';
      this.hub._post({ t: 'cancel', x: this.id, to: this.from, why: 'failed' });
      this._update();
      this.hub._busyCheck();
    }

    _sinkError(sink, e) {
      if (sink) sink.failed = true;
      if (sink !== this.sink || this.closed || !this.active) return;
      console.warn('PastePort direct transfer: could not save', e);
      if (this.sess) this.sess.sendCtl({ t: 'error', m: 'The other device could not save the file' });
      this._stopSession(false);
      this.error = 'Could not save: ' + errText(e);
      this.canResume = false;
      this.state = 'failed';
      this.hub._post({ t: 'cancel', x: this.id, to: this.from, why: 'failed' });
      this._update();
      this.hub._busyCheck();
    }

    async _finish(sess) {
      if (sess !== this.sess) return;
      const sink = this.sink;
      this.state = 'saving';
      this._update();
      try {
        await this.writeChain;
        if (this.state !== 'saving' || this.sink !== sink || sink.failed) return;
        const blob = await sink.close();
        if (this.state !== 'saving' || this.sink !== sink) return;
        this.blob = blob || null;
        this.result = sink.kind === 'picker' ? 'file' : 'download';
        this.savedName = sink.fileName || this.name;
        this.bytes = this.size;
        this.state = 'saved';
        sess.sendCtl({ t: 'saved' });
        this.hub._post({ t: 'saved', x: this.id, to: this.from });
        // The sender closes the connection once it hears "saved".
        this._lingerTimer = setTimeout(() => { if (this.sess === sess) { this.sess = null; sess.kill(); } }, LINGER_MS);
        this._update();
        this.hub._busyCheck();
      } catch (e) {
        this._sinkError(sink, e);
      }
    }

    _onWithdraw(why) {
      if (this.closed || this.state === 'saving' || this.state === 'saved') return;
      if (this.state === 'offered') { this._end('withdrawn'); return; }
      if (this.state === 'cancelled' || this.state === 'gone') return;
      this._stopSession(false);
      this._dropSink();
      this.canResume = false;
      this.error = why === 'cancel' ? 'Cancelled by the sender'
        : why === 'error' ? 'The sender could not read the file'
        : why === 'bye' ? 'The sender closed the page'
        : 'No longer available';
      this.state = why === 'cancel' || why === 'error' ? 'cancelled' : 'gone';
      this._update();
      this.hub._busyCheck();
    }

    _dropSink() {
      const sink = this.sink;
      this.sink = null;
      if (sink) this.writeChain.then(() => sink.abort());
    }

    /** Remove from the hub. `again` lets the same offer show up again later. */
    _end(why, again) {
      if (this.closed) return;
      this._stopSession(false);
      clearTimeout(this._lingerTimer);
      this.closed = true;
      if (this.hub.incoming.get(this.key) === this) this.hub.incoming.delete(this.key);
      if (!again) this.hub._ended.add(this.key);
      this.state = why;
      this._update(true);
      this.hub._busyCheck();
    }

    _shutdown() {
      this._stopSession(false);
      clearTimeout(this._lingerTimer);
      clearTimeout(this._updTimer);
      if (this.state === 'saved') {
        const sink = this.sink;
        this.sink = null;
        if (sink) sink.discard();
      } else {
        this._dropSink();
      }
      this.closed = true;
    }
  }

  // ---------------------------------------------------------------------------
  // Hub: direct transfers for one room in this tab.
  // ---------------------------------------------------------------------------
  class Hub extends B.Emitter {
    constructor(room, cfg) {
      super();
      this.room = room;
      this.cfg = cfg || {};
      this.relayUrl = relayBase(this.cfg);
      this.tab = randomHex(8);
      this.outgoing = new Map();   // x -> Outgoing
      this.incoming = new Map();   // senderTab:x -> Incoming
      this.sessions = new Map();   // s -> Session
      this._ended = new Set();     // incoming keys the user already answered
      this.closed = false;
      this._busy = false;
      this._bye = null;
      this._sendChain = Promise.resolve();
      this._recvChain = Promise.resolve();
      this._unsub = [
        room.on('signal', (p) => this._onSignal(p)),
        room.on('realtime', (s) => { this._onRealtime(s).catch(() => {}); }),
        room.on('peers', () => this._onPeers()),
      ];
      if (room.realtimeJoined) this._onRealtime('joined').catch(() => {});
    }

    /** True while closing the page would break a transfer. */
    get busy() {
      if (this.closed) return false;
      for (const o of this.outgoing.values()) if (o.state === 'open') return true;
      for (const inc of this.incoming.values()) if (inc.active) return true;
      return false;
    }

    send(file, name) {
      if (this.closed) throw new Error('Not in a room');
      const o = new Outgoing(this, file, name);
      this.outgoing.set(o.id, o);
      iceServers(this.cfg).catch(() => {});
      o._announce();
      this._busyCheck();
      return o;
    }

    close() {
      if (this.closed) return;
      if (this._bye && this.room.realtimeJoined) {
        try { this.room.signal({ d: this._bye }); } catch (_) {}
      }
      this.closed = true;
      for (const o of this.outgoing.values()) o._shutdown();
      for (const inc of this.incoming.values()) inc._shutdown();
      for (const s of Array.from(this.sessions.values())) s.kill();
      for (const off of this._unsub) off();
      this._unsub = [];
      this._busy = false;
    }

    _busyCheck() {
      const b = this.busy;
      if (b !== this._busy) {
        this._busy = b;
        this.emit('busy', b);
      }
    }

    /** Send a signal to the other tabs; waits (briefly) for the realtime channel. */
    _post(msg) {
      msg.from = this.tab;
      const queued = Date.now();
      const run = async () => {
        let d = null;
        while (!this.closed && Date.now() - queued < SIGNAL_WAIT) {
          const room = this.room;
          if (room.realtimeJoined && room.keys) {
            if (!d) d = await C.encryptJson(room.keys, msg, 'p2p');
            if (this.closed) return false;
            if (room.signal({ d })) return true;
          }
          await sleep(250);
        }
        return false;
      };
      const p = this._sendChain.then(run);
      this._sendChain = p.catch(() => false);
      return this._sendChain;
    }

    _onSignal(p) {
      if (this.closed || !p || typeof p.d !== 'string' || p.d.length > 65536) return;
      this._recvChain = this._recvChain.then(async () => {
        if (this.closed || !this.room.keys) return;
        let m;
        try { m = await C.decryptJson(this.room.keys, p.d, 'p2p'); } catch (_) { return; }
        if (this.closed || !m || typeof m !== 'object') return;
        if (typeof m.from !== 'string' || m.from === this.tab) return;
        if (m.to && m.to !== this.tab) return;
        this._dispatch(m);
      }).catch((e) => console.error(e));
    }

    _dispatch(m) {
      const x = typeof m.x === 'string' ? m.x : '';
      switch (m.t) {
        case 'query':
          for (const o of this.outgoing.values()) o._announce(m.from);
          break;
        case 'offer':
          this._onOffer(m);
          break;
        case 'withdraw':
        case 'gone': {
          const inc = this.incoming.get(m.from + ':' + x);
          if (inc) inc._onWithdraw(m.t === 'gone' ? 'gone' : m.why);
          break;
        }
        case 'bye':
          for (const inc of Array.from(this.incoming.values())) if (inc.from === m.from) inc._onWithdraw('bye');
          for (const o of this.outgoing.values()) o._onBye(m.from);
          break;
        case 'accept':
        case 'decline':
        case 'cancel':
        case 'saved': {
          const o = this.outgoing.get(x);
          if (o && o.state === 'open') o._onSignal(m);
          else if (m.t === 'accept') this._post({ t: 'gone', x, to: m.from });
          break;
        }
        case 'sdp':
        case 'ice': {
          const sess = this.sessions.get(m.s);
          if (sess && sess.peerTab === m.from && sess.x === x) sess.queue(m);
          break;
        }
        case 'relay': {
          const sess = this.sessions.get(m.s);
          if (sess && sess.peerTab === m.from && sess.x === x) sess.useRelay(false);
          break;
        }
        default:
          break;
      }
    }

    _onOffer(m) {
      if (typeof m.x !== 'string' || !m.x || m.x.length > 64) return;
      if (!Number.isSafeInteger(m.size) || m.size < 0 || typeof m.name !== 'string') return;
      if (m.dev === this.room.deviceId) return;   // another tab on this device
      const key = m.from + ':' + m.x;
      if (this.incoming.has(key) || this._ended.has(key)) return;
      const inc = new Incoming(this, m);
      this.incoming.set(key, inc);
      iceServers(this.cfg).catch(() => {});
      this.emit('offer', inc);
    }

    async _onRealtime(s) {
      if (this.closed) return;
      if (s !== 'joined') { this._onPeers(); return; }
      if (!this._bye && this.room.keys) this._bye = await C.encryptJson(this.room.keys, { t: 'bye', from: this.tab }, 'p2p');
      if (this.closed) return;
      this._post({ t: 'query' });
      for (const o of this.outgoing.values()) o._announce();
      this._onPeers();
    }

    _onPeers() {
      if (this.closed) return;
      for (const o of Array.from(this.outgoing.values())) {
        o._check();
        o._update();
      }
      // Hide offers from devices that left. They come back if the sender re-announces.
      const peers = this.room.peers || [];
      if (!this.room.realtimeJoined || !peers.some((p) => p.self)) return;
      for (const inc of Array.from(this.incoming.values())) {
        if (inc.state === 'offered' && inc.dev && !peers.some((p) => p.id === inc.dev)) inc._end('withdrawn', true);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Sinks: where a received file is written.
  //   picker: a file the user chose (Chrome/Edge on a computer). Streams to disk.
  //   opfs:   the browser's private storage, then downloaded. Streams to disk, from
  //           the page or, where only workers can write files (Safari before 26), from
  //           opfs-worker.js.
  //   memory: last resort for small enough files.
  // Interface: {kind, fileName?, failed, written, write(at, bytes), close() -> Blob|null, abort(), discard()}
  // ---------------------------------------------------------------------------
  async function pickerSink(handle) {
    const w = await handle.createWritable();
    let written = 0;
    return {
      kind: 'picker',
      fileName: handle.name,
      failed: false,
      get written() { return written; },
      async write(at, data) {
        await w.write({ type: 'write', position: at, data });
        written = Math.max(written, at + data.byteLength);
      },
      async close() { await w.close(); return null; },
      abort() { w.abort().catch(() => {}); },
      discard() {},
    };
  }

  /** Hold a Web Lock until the returned function is called (marks a stored file as in use). */
  function holdLock(name) {
    const locks = root.navigator && root.navigator.locks;
    if (!locks || typeof locks.request !== 'function') return Promise.resolve(() => {});
    return new Promise((resolve) => {
      let release = null;
      const held = new Promise((r) => { release = r; });
      locks.request(name, () => { resolve(release); return held; }).catch(() => resolve(() => {}));
    });
  }

  /** Bytes the browser still lets this site store, or null if it doesn't say. */
  async function storageFree(storage) {
    if (typeof storage.estimate !== 'function') return null;
    try {
      const est = await storage.estimate();
      if (!est || typeof est.quota !== 'number') return null;
      return Math.max(0, est.quota - (est.usage || 0));
    } catch (_) {
      return null;
    }
  }

  /** A short name in browser storage: Safari keeps the real name on disk, where long names fail. */
  function storeName(name) {
    const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name);
    return Date.now() + '-' + randomHex(4) + (ext ? '.' + ext[1].toLowerCase() : '');
  }

  /** A file in browser storage, written from the page. Null where only workers can write files. */
  async function opfsSink(dir, name) {
    if (typeof root.FileSystemFileHandle !== 'function'
      || typeof root.FileSystemFileHandle.prototype.createWritable !== 'function') return null;
    const fname = storeName(name);
    const release = await holdLock(STORE_DIR + ':' + fname);
    let fh;
    let w;
    try {
      fh = await dir.getFileHandle(fname, { create: true });
      w = await fh.createWritable();
    } catch (e) {
      await dir.removeEntry(fname).catch(() => {});
      release();
      throw e;
    }
    let written = 0;
    let closed = false;
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      Promise.resolve(closed ? null : w.abort())
        .catch(() => {})
        .then(() => dir.removeEntry(fname))
        .catch(() => {})
        .then(release);
    };
    return {
      kind: 'opfs',
      failed: false,
      get written() { return written; },
      async write(at, data) {
        await w.write({ type: 'write', position: at, data });
        written = Math.max(written, at + data.byteLength);
      },
      async close() {
        await w.close();
        closed = true;
        return fh.getFile();
      },
      abort: remove,
      // Keep the file a while so the download can finish reading it.
      discard() { setTimeout(remove, 10 * 60 * 1000); },
    };
  }

  /** A file in browser storage, written by opfs-worker.js (Safari before 26, iPhone and iPad). */
  async function workerSink(dir, name) {
    if (typeof root.Worker !== 'function') return null;
    const fname = storeName(name);
    const release = await holdLock(STORE_DIR + ':' + fname);
    let worker;
    try {
      worker = new root.Worker(WORKER_URL);
    } catch (e) {
      release();
      throw e;
    }
    const waits = new Map();
    let seq = 0;
    let broken = null;
    const breakAll = (e) => {
      broken = broken || e;
      for (const p of waits.values()) p.reject(broken);
      waits.clear();
    };
    worker.onmessage = (ev) => {
      const m = ev.data || {};
      const p = waits.get(m.id);
      if (!p) return;
      waits.delete(m.id);
      if (m.ok) { p.resolve(); return; }
      const e = new Error(m.message || 'Storage error');
      e.name = m.name || 'Error';
      p.reject(e);
    };
    worker.onerror = (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      breakAll(new Error('the storage worker failed' + (ev && ev.message ? ': ' + ev.message : '')));
    };
    const call = (t, extra, transfer) => new Promise((resolve, reject) => {
      if (broken) { reject(broken); return; }
      const id = ++seq;
      waits.set(id, { resolve, reject });
      worker.postMessage(Object.assign({ id, t }, extra), transfer || []);
    });
    const timer = setTimeout(() => breakAll(new Error('the storage worker did not start')), SIGNAL_WAIT);
    try {
      await call('open', { dir: STORE_DIR, name: fname });
    } catch (e) {
      worker.terminate();
      await dir.removeEntry(fname).catch(() => {});
      release();
      throw e;
    } finally {
      clearTimeout(timer);
    }
    let written = 0;
    let closed = false;
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      Promise.resolve(closed ? null : call('close'))
        .catch(() => {})
        .then(() => { worker.terminate(); return dir.removeEntry(fname); })
        .catch(() => {})
        .then(release);
    };
    return {
      kind: 'opfs',
      failed: false,
      get written() { return written; },
      async write(at, data) {
        const len = data.byteLength;
        // Hand the bytes over instead of copying them; nothing else uses them after this.
        const buf = data.byteOffset === 0 && len === data.buffer.byteLength ? data.buffer : data.slice().buffer;
        await call('write', { at, data: buf }, [buf]);
        written = Math.max(written, at + len);
      },
      async close() {
        await call('close');
        closed = true;
        worker.terminate();
        return (await dir.getFileHandle(fname)).getFile();
      },
      abort: remove,
      discard() { setTimeout(remove, 10 * 60 * 1000); },
    };
  }

  function memorySink(mime) {
    let blobs = [];
    let pending = [];
    let pendingBytes = 0;
    let written = 0;
    const roll = () => {
      if (!pending.length) return;
      blobs.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    };
    return {
      kind: 'memory',
      failed: false,
      get written() { return written; },
      async write(at, data) {
        if (at !== written) throw new Error('Out of order write');
        pending.push(data);
        pendingBytes += data.byteLength;
        written += data.byteLength;
        if (pendingBytes >= 32 * 1024 * 1024) roll();
      },
      async close() {
        roll();
        return new Blob(blobs, { type: mime || 'application/octet-stream' });
      },
      abort() { blobs = []; pending = []; },
      discard() { blobs = []; pending = []; },
    };
  }

  /**
   * Pick where to save a received file. Call it straight from a click handler:
   * the save dialog needs the user's click. Resolves to null if the user cancels.
   */
  function openSink(name, size, mime) {
    let picked = null;
    if (hasPicker()) {
      try {
        picked = Promise.resolve(root.showSaveFilePicker({ suggestedName: name, id: 'pasteport', startIn: 'downloads' }));
      } catch (e) {
        picked = Promise.reject(e);
      }
      picked.catch(() => {});
    }
    return (async () => {
      if (picked) {
        try {
          return await pickerSink(await picked);
        } catch (e) {
          if (e && e.name === 'AbortError') return null;
          console.warn('PastePort: save dialog failed, using browser storage', e);
        }
      }
      const storage = root.navigator && root.navigator.storage;
      let free = null;
      let why = null;
      if (storage && typeof storage.getDirectory === 'function') {
        free = await storageFree(storage);
        if (free !== null && free < size + STORE_MARGIN) {
          why = 'no space';
        } else {
          try {
            const dir = await (await storage.getDirectory()).getDirectoryHandle(STORE_DIR, { create: true });
            for (const make of [opfsSink, workerSink]) {
              try {
                const sink = await make(dir, name);
                if (sink) return sink;
              } catch (e) {
                why = e;
                console.warn('PastePort: could not write to browser storage', e);
              }
            }
          } catch (e) {
            why = e;
            console.warn('PastePort: browser storage unavailable', e);
          }
        }
      }
      if (size <= MEMORY_LIMIT) return memorySink(mime);
      if (why === 'no space') {
        throw new Error('not enough free space. This file needs ' + sizeText(size + STORE_MARGIN)
          + ' and this browser can only use ' + sizeText(free) + ' more. Free up some space and try again.');
      }
      throw new Error('this browser cannot save a file this big' + (why ? ' (' + errText(why) + ')' : '')
        + '. Open this page in Safari, Chrome or Edge (not a private window or an app\'s built-in browser)'
        + ' and keep it up to date (on iPhone or iPad: update iOS).');
    })();
  }

  function sizeText(n) {
    return n >= 1024 * 1024 * 1024 ? (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB' : Math.round(n / (1024 * 1024)) + ' MB';
  }

  /** Delete stored files left behind by closed tabs. */
  async function cleanupStorage() {
    try {
      const storage = root.navigator && root.navigator.storage;
      if (!storage || typeof storage.getDirectory !== 'function') return;
      const top = await storage.getDirectory();
      let dir;
      try { dir = await top.getDirectoryHandle(STORE_DIR); } catch (_) { return; }
      if (typeof dir.entries !== 'function') return;
      const locks = root.navigator.locks && typeof root.navigator.locks.request === 'function' ? root.navigator.locks : null;
      const names = [];
      for await (const entry of dir.entries()) names.push(entry[0]);
      for (const name of names) {
        const base = name.endsWith('.crswap') ? name.slice(0, -7) : name;
        let stale;
        if (locks) {
          stale = await locks.request(STORE_DIR + ':' + base, { ifAvailable: true }, (lock) => !!lock);
        } else {
          const t = parseInt(base, 10);
          stale = !(t > 0) || Date.now() - t > 24 * 3600 * 1000;
        }
        if (stale) await dir.removeEntry(name).catch(() => {});
      }
    } catch (_) {
      // Best effort.
    }
  }

  root.ClipP2P = { Hub, openSink, hasPicker, supported, cleanupStorage, safeFileName };
})(typeof window !== 'undefined' ? window : globalThis);
