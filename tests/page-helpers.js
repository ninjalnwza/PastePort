/*
 * Browser-side helpers shared by e2e.js and live-test.js. Both functions are
 * passed to context.addInitScript(), so they run inside every page before the
 * app and must not reference anything from this Node module.
 */
'use strict';

// An in-memory navigator.clipboard, so tests never touch the real clipboard.
function fakeClipboard() {
  const state = { items: [], writes: 0 };
  class FakeClipboardItem {
    constructor(data) { this._data = Object.assign({}, data); this.types = Object.keys(data); }
    async getType(type) {
      if (!(type in this._data)) throw new DOMException('No ' + type, 'NotFoundError');
      const v = await this._data[type];
      return v instanceof Blob ? v : new Blob([v], { type });
    }
  }
  const textItem = (text) => new FakeClipboardItem({ 'text/plain': new Blob([String(text)], { type: 'text/plain' }) });
  const clipboard = {
    async writeText(text) { state.items = [textItem(text)]; state.writes += 1; },
    async readText() {
      const it = state.items[0];
      return it && it.types.includes('text/plain') ? (await it.getType('text/plain')).text() : '';
    },
    async write(items) {
      const out = [];
      for (const it of items) {
        const data = {};
        for (const t of it.types) data[t] = await it.getType(t);
        out.push(new FakeClipboardItem(data));
      }
      state.items = out;
      state.writes += 1;
    },
    async read() { return state.items.slice(); },
    addEventListener() {}, removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, 'clipboard', { get() { return clipboard; }, configurable: true });
  window.ClipboardItem = FakeClipboardItem;
  const hex = (buf) => Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join('');
  window.__clip = {
    get writes() { return state.writes; },
    setText(text) { state.items = [textItem(text)]; },
    async snapshot() {
      const it = state.items[0];
      if (!it) return null;
      const out = {};
      for (const t of it.types) {
        const b = await it.getType(t);
        out[t] = t.startsWith('text/') ? await b.text()
          : { size: b.size, sha256: hex(await crypto.subtle.digest('SHA-256', await b.arrayBuffer())) };
      }
      return out;
    },
  };
}

// Device name shown to the other computer (only if none is saved yet).
function presetName(name) {
  try {
    if (!localStorage.getItem('clipshare.settings')) localStorage.setItem('clipshare.settings', JSON.stringify({ deviceName: name }));
  } catch (_) { /* about:blank */ }
}

// Hooks for direct (browser to browser) transfers:
//   window.showSaveFilePicker  a fake save dialog that keeps the file in memory;
//                              window.__picker.files[name] = {state, size, sha256, log, pending}
//   window.__picker.delay      ms added to every write, to slow a transfer down
//   window.__picker.cancel     true: the user cancels the dialog
//   window.__pcs               every RTCPeerConnection the page created
//   window.__blockDirect       true: remote ICE candidates are dropped, so no direct
//                              connection forms (set it on both pages: one side
//                              alone still learns the other from its checks)
//   window.__failSetup         true: setRemoteDescription fails, so setting up a
//                              direct connection throws
function directTransferHooks() {
  const hex = (buf) => Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join('');
  const ctl = { files: {}, delay: 0, cancel: false, picks: 0 };
  const bytesOf = async (d) => {
    if (d instanceof Blob) return new Uint8Array(await d.arrayBuffer());
    if (d instanceof ArrayBuffer) return new Uint8Array(d);
    if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    return new TextEncoder().encode(String(d));
  };
  ctl.fn = async function showSaveFilePicker(opts) {
    ctl.picks += 1;
    if (ctl.cancel) throw new DOMException('The user aborted a request.', 'AbortError');
    const name = (opts && opts.suggestedName) || 'download';
    return {
      kind: 'file',
      name,
      async createWritable() {
        let buf = new Uint8Array(1024 * 1024);
        let size = 0;
        const rec = { state: 'writing', size: 0, log: [], pending: 0 };
        ctl.files[name] = rec;
        return {
          async write(arg) {
            rec.pending += 1;
            try {
              if (ctl.delay) await new Promise((r) => setTimeout(r, ctl.delay));
              if (rec.state !== 'writing') throw new TypeError('The stream is closed');
              const positioned = arg && typeof arg === 'object' && arg.type === 'write';
              const at = positioned && typeof arg.position === 'number' ? arg.position : size;
              const bytes = await bytesOf(positioned ? arg.data : arg);
              const end = at + bytes.byteLength;
              if (end > buf.byteLength) {
                const bigger = new Uint8Array(Math.max(end, buf.byteLength * 2));
                bigger.set(buf.subarray(0, size));
                buf = bigger;
              }
              buf.set(bytes, at);
              size = Math.max(size, end);
              rec.size = size;
              rec.log.push(at);
            } finally {
              rec.pending -= 1;
            }
          },
          async close() {
            if (rec.state !== 'writing') throw new TypeError('The stream is closed');
            rec.state = 'closed';
            rec.sha256 = hex(await crypto.subtle.digest('SHA-256', buf.subarray(0, size)));
            buf = null;
          },
          async abort() { rec.state = 'aborted'; buf = null; },
        };
      },
    };
  };
  window.showSaveFilePicker = ctl.fn;
  window.__picker = ctl;
  window.__pcs = [];
  window.__blockDirect = false;
  window.__failSetup = false;
  const Native = window.RTCPeerConnection;
  if (typeof Native === 'function') {
    window.RTCPeerConnection = class extends Native {
      constructor(...args) { super(...args); window.__pcs.push(this); }
      addIceCandidate(c, ...rest) {
        return window.__blockDirect ? Promise.resolve() : super.addIceCandidate(c, ...rest);
      }
      setRemoteDescription(d, ...rest) {
        if (window.__failSetup) return Promise.reject(new Error('test: direct setup failed'));
        if (window.__blockDirect && d && typeof d.sdp === 'string') {
          d = { type: d.type, sdp: d.sdp.split('\r\n').filter((l) => !l.startsWith('a=candidate')).join('\r\n') };
        }
        return super.setRemoteDescription(d, ...rest);
      }
    };
  }
}

module.exports = { fakeClipboard, presetName, directTransferHooks };
