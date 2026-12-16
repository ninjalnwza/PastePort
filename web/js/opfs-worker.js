/*
 * PastePort: writes a file received by a direct transfer into the browser's
 * private storage. p2p.js uses it where the page itself can't stream into a
 * file: Safari before 26 (every browser on iPhone and iPad) only lets workers
 * write files, with createSyncAccessHandle.
 *
 * Requests {id, t}: open {dir, name}, write {at, data: ArrayBuffer}, close.
 * Replies {id, ok, name?, message?}.
 */
'use strict';

let handle = null;
let queue = Promise.resolve();

async function run(m) {
  switch (m.t) {
    case 'open': {
      const top = await navigator.storage.getDirectory();
      const dir = await top.getDirectoryHandle(m.dir, { create: true });
      const fh = await dir.getFileHandle(m.name, { create: true });
      if (typeof fh.createSyncAccessHandle !== 'function') throw new Error('createSyncAccessHandle is not supported');
      handle = await fh.createSyncAccessHandle();
      return;
    }
    case 'write': {
      if (!handle) throw new Error('The file is closed');
      const bytes = new Uint8Array(m.data);
      let done = 0;
      while (done < bytes.byteLength) {
        let n;
        try {
          n = handle.write(done ? bytes.subarray(done) : bytes, { at: m.at + done });
        } catch (e) {
          if (e && e.name === 'QuotaExceededError') throw e;
          throw new Error('could not write the file (' + ((e && e.message) || e) + '). Is the device full?');
        }
        if (!(n > 0)) throw new Error('could not write the file. Is the device full?');
        done += n;
      }
      return;
    }
    case 'close': {
      const h = handle;
      handle = null;
      if (!h) return;
      // Safari before 16.4 returns promises from these.
      try {
        await h.flush();
      } finally {
        await h.close();
      }
      return;
    }
    default:
      throw new Error('Unknown request');
  }
}

self.onmessage = (ev) => {
  const m = ev.data || {};
  queue = queue.then(() => run(m)).then(
    () => self.postMessage({ id: m.id, ok: true }),
    (e) => self.postMessage({ id: m.id, ok: false, name: (e && e.name) || 'Error', message: String((e && e.message) || e) }));
};
