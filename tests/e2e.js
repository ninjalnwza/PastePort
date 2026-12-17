/*
 * End-to-end test: two browser "computers" talk through the mock backend.
 * Uses the system Chrome via playwright-core and a fake in-page clipboard, so
 * the real clipboard is never touched.
 *
 *   node e2e.js            (HEADED=1 to watch, PW_CHANNEL=msedge to use Edge)
 *   node e2e.js --pg       same, but the backend is the real supabase/setup.sql
 *                          running in PGlite instead of the in-memory copy
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium, devices } = require('playwright-core');
const { createMockServer } = require('./mock-server');
const { fakeClipboard, presetName, directTransferHooks } = require('./page-helpers');
const { decodeQr } = require('./qr-decode');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pg = process.argv.includes('--pg');
  const server = createMockServer({ pg });
  const { url } = await server.listen(0);
  console.log('mock server (' + (pg ? 'setup.sql in PGlite' : 'in-memory backend') + ') at ' + url);
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    headless: !process.env.HEADED,
    // Direct transfers: let the two local browsers connect over plain host addresses.
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection'],
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipshare-e2e-'));
  const pageErrors = [];
  const results = [];

  async function device(name, extra) {
    const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1000, height: 760 }, ...extra });
    await ctx.addInitScript(fakeClipboard);
    await ctx.addInitScript(presetName, name);
    await ctx.addInitScript(directTransferHooks);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(name + ': ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(name + ' console: ' + m.text()); });
    return { name, ctx, page };
  }

  const clip = (page) => page.evaluate(() => window.__clip.snapshot());
  const clipWrites = (page) => page.evaluate(() => window.__clip.writes);
  const itemWith = (page, text) => page.locator('#items .item', { hasText: text });
  const itemCount = (page) => page.locator('#items .item').count();
  const waitStatus = (page, s, timeout) => page.waitForSelector('#status[data-state="' + s + '"]', { timeout: timeout || 15000 });
  async function waitClipText(page, text, timeout) {
    await page.waitForFunction(async (t) => {
      const s = await window.__clip.snapshot();
      return !!s && s['text/plain'] === t;
    }, text, { timeout: timeout || 10000, polling: 100 });
  }
  async function sendChat(page, text) {
    await page.fill('#message', text);
    await page.press('#message', 'Enter');
  }

  async function step(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log('  PASS  ' + name + ' (' + (Date.now() - t0) + ' ms)');
    } catch (e) {
      results.push({ name, ok: false });
      console.log('  FAIL  ' + name + '\n        ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n        '));
      throw e;
    }
  }

  const A = await device('PC-A');
  const B = await device('PC-B');
  let code = '';
  let qrLink = '';

  try {
    await step('lobby loads with backend configured, under the vercel.json CSP', async () => {
      const res = await A.page.goto(url);
      assert.match(res.headers()['content-security-policy'] || '', /default-src 'self'/);
      await A.page.waitForSelector('#lobby:not([hidden])');
      assert.strictEqual(await A.page.isHidden('#config-warning'), true);
    });

    await step('host creates a room and goes live', async () => {
      await A.page.click('#create-btn');
      await A.page.waitForSelector('#room:not([hidden])');
      code = (await A.page.textContent('#room-code')).trim();
      assert.match(code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
      await waitStatus(A.page, 'live');
      await A.page.waitForSelector('#empty:not([hidden])');
      assert.strictEqual((await A.page.textContent('#empty-code')).trim(), code);
      assert.match(await A.page.textContent('#peers'), /Waiting for the other computer/);
      qrLink = await decodeQr(A.page.locator('#empty-qr svg'));
      assert.strictEqual(qrLink, url + '/#join=' + code);
    });

    await step('joiner enters the code (lowercase, no dash) and both see each other', async () => {
      await B.page.goto(url);
      await B.page.fill('#join-code', code.replace('-', '').toLowerCase());
      assert.strictEqual(await B.page.inputValue('#join-code'), code);
      await B.page.press('#join-code', 'Enter');
      await B.page.waitForSelector('#room:not([hidden])');
      assert.strictEqual((await B.page.textContent('#room-code')).trim(), code);
      await waitStatus(B.page, 'live');
      await A.page.waitForFunction(() => /PC-B/.test(document.querySelector('#peers').textContent));
      await B.page.waitForFunction(() => /PC-A/.test(document.querySelector('#peers').textContent));
    });

    await step('chat text arrives and is auto-copied', async () => {
      await sendChat(B.page, 'hello from B');
      await itemWith(B.page, 'hello from B').waitFor();
      assert.strictEqual(await B.page.inputValue('#message'), '');
      assert.ok(await itemWith(B.page, 'hello from B').evaluate((n) => n.classList.contains('mine')));
      await itemWith(A.page, 'hello from B').waitFor({ timeout: 5000 });
      await waitClipText(A.page, 'hello from B');
      assert.ok(!(await itemWith(A.page, 'hello from B').evaluate((n) => n.classList.contains('mine'))));
    });

    await step('phone (Pixel 7, dark mode) opens the scanned QR link, joins and sends text', async () => {
      const P = await device('Phone', { ...devices['Pixel 7'], colorScheme: 'dark' });
      await P.page.goto(qrLink);
      await P.page.waitForSelector('#room:not([hidden])');
      assert.strictEqual((await P.page.textContent('#room-code')).trim(), code);
      await waitStatus(P.page, 'live');
      await A.page.waitForFunction(() => /Phone/.test(document.querySelector('#peers').textContent));
      await itemWith(P.page, 'hello from B').waitFor({ timeout: 5000 });
      assert.ok(await P.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'page scrolls sideways');
      assert.ok((await P.page.locator('.topbar').boundingBox()).height < 60, 'top bar wraps onto two lines');
      await P.page.setViewportSize({ width: 360, height: 760 });
      assert.ok(await P.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'page scrolls sideways at 360 px');
      assert.ok((await P.page.locator('.topbar').boundingBox()).height < 60, 'top bar wraps onto two lines at 360 px');
      assert.ok(await P.page.isVisible('#invite-btn'));
      assert.ok(await P.page.isHidden('#invite-btn .btn-label'));
      await sendChat(P.page, 'sent from the phone');
      await itemWith(A.page, 'sent from the phone').waitFor({ timeout: 5000 });
      await waitClipText(A.page, 'sent from the phone');
      await P.page.click('#invite-btn');
      await P.page.waitForSelector('#invite[open]');
      assert.strictEqual(await decodeQr(P.page.locator('#invite-qr svg')), qrLink);
      await P.page.click('#invite button[value="close"]');
      await P.page.waitForSelector('#invite', { state: 'hidden' });
      await P.page.click('#leave-btn');
      await P.page.waitForSelector('#lobby:not([hidden])');
      await P.ctx.close();
      await A.page.waitForFunction(() => !/Phone/.test(document.querySelector('#peers').textContent));
    });

    await step('Invite button shows the code and QR code; Copy invite link copies the link', async () => {
      await A.page.click('#invite-btn');
      await A.page.waitForSelector('#invite[open]');
      assert.strictEqual((await A.page.textContent('#invite-code')).trim(), code);
      assert.strictEqual(await decodeQr(A.page.locator('#invite-qr svg')), qrLink);
      await A.page.click('#invite-copy-link');
      await waitClipText(A.page, qrLink);
      await A.page.waitForFunction(() => document.querySelector('#invite-copy-link').textContent === 'Copied');
      await A.page.mouse.click(5, 5);
      await A.page.waitForSelector('#invite', { state: 'hidden' });
    });

    await step('Ctrl+V on the page sends rich text; receiver gets text + html, page shows plain text', async () => {
      await A.page.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'Formatted text');
        dt.setData('text/html', '<b>Formatted</b> <img src=x onerror="window.__xss=1"> text');
        document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await itemWith(B.page, 'Formatted text').waitFor({ timeout: 5000 });
      await waitClipText(B.page, 'Formatted text');
      const snap = await clip(B.page);
      assert.match(snap['text/html'], /<b>Formatted<\/b>/);
      assert.strictEqual(await B.page.locator('#items b, #items img').count(), 0);
      assert.strictEqual(await B.page.evaluate(() => window.__xss), undefined);
    });

    await step('file (2.5 MB, 3 chunks) is uploaded, auto-downloaded and byte-identical', async () => {
      const data = crypto.randomBytes(2.5 * 1024 * 1024);
      const file = path.join(tmp, 'report.bin');
      fs.writeFileSync(file, data);
      const dlPromise = B.page.waitForEvent('download', { timeout: 30000 });
      await A.page.setInputFiles('#file-input', file);
      const dl = await dlPromise;
      assert.strictEqual(dl.suggestedFilename(), 'report.bin');
      const saved = path.join(tmp, 'downloaded.bin');
      await dl.saveAs(saved);
      assert.strictEqual(sha256(fs.readFileSync(saved)), sha256(data));
      await itemWith(A.page, 'report.bin').waitFor();
      assert.strictEqual(await A.page.locator('#uploads > *').count(), 0);
      assert.match(await itemWith(B.page, 'report.bin').textContent(), /2\.5 MB/);
    });

    await step('a file waits while the server frees space, then goes through', async () => {
      await fetch(url + '/__mock/config?beginWait=2');
      const file = path.join(tmp, 'after-wait.txt');
      fs.writeFileSync(file, 'sent once there was space');
      await A.page.setInputFiles('#file-input', file);
      await A.page.locator('#uploads .item', { hasText: 'Waiting for space on the server' }).waitFor({ timeout: 10000 });
      await itemWith(B.page, 'after-wait.txt').waitFor({ timeout: 20000 });
      await A.page.waitForFunction(() => !document.querySelector('#uploads > *'));
      assert.strictEqual(await itemWith(A.page, 'after-wait.txt').count(), 1);
    });

    await step('pasted screenshot shows a preview and lands on the other clipboard as PNG', async () => {
      const pngSha = await B.page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 64; c.height = 48;
        const g = c.getContext('2d');
        g.fillStyle = '#e11d48'; g.fillRect(0, 0, 64, 48);
        g.fillStyle = '#fff'; g.fillRect(8, 8, 20, 20);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
        document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        return Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, '0')).join('');
      });
      const img = A.page.locator('#items img.preview').last();
      await img.waitFor({ timeout: 10000 });
      assert.match(await img.getAttribute('alt'), /^clipboard-\d{8}-\d{6}\.png$/);
      await A.page.waitForFunction(() => {
        const i = document.querySelectorAll('#items img.preview');
        return i.length && i[i.length - 1].complete && i[i.length - 1].naturalWidth === 64;
      });
      await A.page.waitForFunction(async () => {
        const s = await window.__clip.snapshot();
        return !!(s && s['image/png']);
      }, null, { timeout: 10000 });
      assert.strictEqual((await clip(A.page))['image/png'].sha256, pngSha);
    });

    await step('delete removes the item on both computers', async () => {
      await itemWith(A.page, 'hello from B').locator('button', { hasText: 'Delete' }).click();
      await itemWith(A.page, 'hello from B').waitFor({ state: 'detached', timeout: 5000 });
      await itemWith(B.page, 'hello from B').waitFor({ state: 'detached', timeout: 5000 });
    });

    await step('window in background: banner + title, copied when the window gets focus', async () => {
      await B.page.evaluate(() => { document.hasFocus = () => false; });
      const before = await clipWrites(B.page);
      await sendChat(A.page, 'while you were away');
      await B.page.waitForSelector('#pending-banner:not([hidden])', { timeout: 5000 });
      assert.match(await B.page.title(), /^\(1\)/);
      assert.strictEqual(await clipWrites(B.page), before);
      await B.page.evaluate(() => { delete document.hasFocus; window.dispatchEvent(new Event('focus')); });
      await waitClipText(B.page, 'while you were away');
      await B.page.waitForSelector('#pending-banner', { state: 'hidden' });
      assert.strictEqual(await B.page.title(), 'PastePort');
    });

    await step('auto-send clipboard on focus, without echoing received items back', async () => {
      await B.page.click('#settings-btn');
      await B.page.check('#opt-autosend');
      await B.page.waitForTimeout(200);
      assert.strictEqual(await B.page.isChecked('#opt-autosend'), true);
      await B.page.click('#settings button[value="close"]');
      // Clipboard content that was already there when enabling is not sent.
      await B.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sleep(700);
      assert.strictEqual(await itemWith(A.page, 'while you were away').count(), 1);
      // New clipboard content is sent on focus.
      await B.page.evaluate(() => { window.__clip.setText('copied on B'); window.dispatchEvent(new Event('focus')); });
      await itemWith(A.page, 'copied on B').waitFor({ timeout: 5000 });
      assert.match(await itemWith(A.page, 'copied on B').textContent(), /clipboard/);
      await waitClipText(A.page, 'copied on B');
      // Items received from A are auto-copied on B but must not bounce back.
      await sendChat(A.page, 'echo test');
      await waitClipText(B.page, 'echo test');
      await B.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sleep(1000);
      assert.strictEqual(await itemWith(A.page, 'echo test').count(), 1);
      assert.strictEqual(await itemWith(B.page, 'echo test').count(), 1);
    });

    await step('long text is truncated with "Show all"', async () => {
      const long = 'L'.repeat(1400) + ' END-OF-PREVIEW ' + 'x'.repeat(2000) + ' THE-REAL-END';
      await A.page.fill('#message', long);
      await A.page.click('#send-btn');
      const item = itemWith(B.page, 'END-OF-PREVIEW');
      await item.waitFor({ timeout: 5000 });
      assert.doesNotMatch(await item.textContent(), /THE-REAL-END/);
      await item.locator('button', { hasText: 'Show all' }).click();
      assert.match(await item.textContent(), /THE-REAL-END/);
      await waitClipText(B.page, long);
    });

    await step('WebSocket blocked: falls back to polling, then recovers to live', async () => {
      server.setWsEnabled(false);
      await waitStatus(A.page, 'polling', 10000);
      await waitStatus(B.page, 'polling', 10000);
      assert.match(await B.page.textContent('#peers'), /Online status unavailable/);
      await sendChat(A.page, 'sent while polling');
      await itemWith(B.page, 'sent while polling').waitFor({ timeout: 10000 });
      server.setWsEnabled(true);
      await waitStatus(A.page, 'live', 45000);
      await waitStatus(B.page, 'live', 45000);
      await B.page.waitForFunction(() => /PC-A/.test(document.querySelector('#peers').textContent), null, { timeout: 10000 });
    });

    await step('reload restores the room and history without auto-copying old items', async () => {
      const count = await itemCount(B.page);
      await B.page.reload();
      await B.page.waitForSelector('#room:not([hidden])');
      await waitStatus(B.page, 'live');
      await B.page.waitForFunction((n) => document.querySelectorAll('#items .item').length === n, count, { timeout: 5000 });
      await sleep(500);
      assert.strictEqual(await clipWrites(B.page), 0);
      assert.strictEqual(await B.page.isHidden('#empty'), true);
    });

    await step('invite link joins the room; other rooms are isolated', async () => {
      const C = await device('PC-C');
      await C.page.goto(url + '/#join=' + code);
      await C.page.waitForSelector('#room:not([hidden])');
      assert.strictEqual(C.page.url().includes('#'), false);
      await itemWith(C.page, 'copied on B').waitFor({ timeout: 5000 });
      await A.page.waitForFunction(() => /PC-C/.test(document.querySelector('#peers').textContent));
      await C.page.click('#leave-btn');
      await C.page.waitForSelector('#lobby:not([hidden])');
      assert.match(await C.page.textContent('#recent-list'), new RegExp(code));
      await A.page.waitForFunction(() => !/PC-C/.test(document.querySelector('#peers').textContent));
      await C.page.click('#create-btn');
      await C.page.waitForSelector('#empty:not([hidden])');
      assert.strictEqual(await itemCount(C.page), 0);
      await C.ctx.close();
    });

    await step('realtime join without access_token when the server refuses the key as a token', async () => {
      await fetch(url + '/__mock/config?rejectAccessToken=1');
      const D = await device('PC-D');
      await D.page.goto(url + '/#join=' + code);
      await waitStatus(D.page, 'live', 15000);
      await A.page.waitForFunction(() => /PC-D/.test(document.querySelector('#peers').textContent));
      await D.ctx.close();
      await fetch(url + '/__mock/config?rejectAccessToken=0');
    });

    await step('server error on upload shows a retry button that works', async () => {
      await fetch(url + '/__mock/fail?fn=clip_file_finish&status=400&count=1');
      const file = path.join(tmp, 'notes.txt');
      fs.writeFileSync(file, 'some notes');
      await A.page.setInputFiles('#file-input', file);
      const failed = A.page.locator('#uploads .item.failed');
      await failed.waitFor({ timeout: 5000 });
      await failed.locator('button', { hasText: 'Retry' }).click();
      await itemWith(B.page, 'notes.txt').waitFor({ timeout: 5000 });
      assert.strictEqual(await A.page.locator('#uploads > *').count(), 0);
    });

    // ---- Direct transfers (browser to browser), used for files over the server limit.
    // p2pMinSize = 1 makes A send every file directly, so small files can test it.
    const direct = (page, name) => page.locator('#uploads .item.p2p', { hasText: name });
    const statusOf = (card, text) => card.locator('.p2p-status', { hasText: text });
    const picked = (page, name) => page.evaluate((n) => window.__picker.files[n] || null, name);
    // fill: one byte value for the whole file instead of random bytes.
    async function sendDirectFile(name, bytes, fill) {
      const data = fill === undefined ? crypto.randomBytes(bytes) : Buffer.alloc(bytes, fill);
      const file = path.join(tmp, name);
      fs.writeFileSync(file, data);
      await A.page.setInputFiles('#file-input', file);
      return sha256(data);
    }
    async function dismissBoth(name) {
      for (const page of [A.page, B.page]) {
        const card = direct(page, name);
        await card.locator('button', { hasText: 'Dismiss' }).click();
        await card.waitFor({ state: 'detached', timeout: 5000 });
      }
    }
    // Files kept in browser storage (OPFS) that were not there before.
    const storedFiles = (page) => page.evaluate(async () => {
      let dir;
      try {
        dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('pasteport-transfers');
      } catch (_) {
        return [];
      }
      const out = [];
      for await (const [name, h] of dir.entries()) out.push({ name, size: h.kind === 'file' ? (await h.getFile()).size : -1 });
      return out;
    });
    const newFiles = (before, after) => after.filter((f) => !before.some((b) => b.name === f.name));

    await step('direct transfer: a big file goes browser to browser, is saved where the user picks, never stored', async () => {
      await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 1; });
      const begins = server.stats.rpc.clip_file_begin || 0;
      const relayed = server.stats.relay.connections;
      const hash = await sendDirectFile('big-video.bin', 5 * 1024 * 1024);
      const out = direct(A.page, 'big-video.bin');
      await statusOf(out, 'Waiting for PC-B to accept').waitFor({ timeout: 10000 });
      const inc = direct(B.page, 'big-video.bin');
      await statusOf(inc, 'not stored on the server').waitFor({ timeout: 10000 });
      assert.match(await inc.textContent(), /PC-A[\s\S]*5\.0 MB/);
      await inc.locator('button', { hasText: 'Save' }).click();
      await statusOf(inc, 'Saved as big-video.bin').waitFor({ timeout: 90000 });
      const saved = await picked(B.page, 'big-video.bin');
      assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', 5 * 1024 * 1024, hash]);
      await statusOf(out, 'Received by PC-B').waitFor({ timeout: 10000 });
      assert.strictEqual(await out.getAttribute('data-state'), 'done');
      assert.strictEqual(server.stats.rpc.clip_file_begin || 0, begins, 'the file went through the server');
      assert.strictEqual(server.stats.relay.connections, relayed, 'the file went through the relay');
      assert.strictEqual(await itemWith(A.page, 'big-video.bin').count(), 0);
      assert.strictEqual(await itemWith(B.page, 'big-video.bin').count(), 0);
      await dismissBoth('big-video.bin');
    });

    await step('direct transfer: declining tells the sender', async () => {
      await sendDirectFile('not-wanted.bin', 256 * 1024);
      const inc = direct(B.page, 'not-wanted.bin');
      await inc.locator('button', { hasText: 'Decline' }).click();
      await inc.waitFor({ state: 'detached', timeout: 5000 });
      const out = direct(A.page, 'not-wanted.bin');
      await statusOf(out, 'Declined').waitFor({ timeout: 10000 });
      assert.strictEqual(await picked(B.page, 'not-wanted.bin'), null);
      await out.locator('button', { hasText: 'Dismiss' }).click();
      await out.waitFor({ state: 'detached', timeout: 5000 });
    });

    await step('direct transfer: Leave asks first; the sender cancels halfway and the partial file is discarded', async () => {
      await B.page.evaluate(() => { window.__picker.delay = 200; });
      await sendDirectFile('cancel-me.bin', 40 * 1024 * 1024);
      const inc = direct(B.page, 'cancel-me.bin');
      await inc.locator('button', { hasText: 'Save' }).click();
      const out = direct(A.page, 'cancel-me.bin');
      await out.locator('.p2p-line', { hasText: 'PC-B' }).filter({ hasText: /\d+%/ }).waitFor({ timeout: 30000 });
      await B.page.waitForFunction(() => (window.__picker.files['cancel-me.bin'] || {}).size > 0);
      let asked = '';
      A.page.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
      await A.page.click('#leave-btn');
      assert.match(asked, /direct file transfer is still running/);
      assert.strictEqual(await A.page.isVisible('#room'), true);
      await out.locator('button', { hasText: 'Cancel' }).click();
      await statusOf(out, 'Cancelled').waitFor({ timeout: 5000 });
      await statusOf(inc, 'Cancelled by the sender').waitFor({ timeout: 10000 });
      await B.page.waitForFunction(() => (window.__picker.files['cancel-me.bin'] || {}).state === 'aborted', null, { timeout: 10000 });
      await B.page.evaluate(() => { window.__picker.delay = 0; });
      await dismissBoth('cancel-me.bin');
    });

    await step('direct transfer: the receiver cancels, then Try again resumes where it stopped', async () => {
      await B.page.evaluate(() => { window.__picker.delay = 150; });
      const hash = await sendDirectFile('resume-me.bin', 40 * 1024 * 1024);
      const inc = direct(B.page, 'resume-me.bin');
      await inc.locator('button', { hasText: 'Save' }).click();
      await B.page.waitForFunction(() => (window.__picker.files['resume-me.bin'] || {}).size >= 4 * 1048576, null, { timeout: 60000 });
      await inc.locator('button', { hasText: 'Cancel' }).click();
      await statusOf(inc, 'Stopped: Cancelled').waitFor({ timeout: 5000 });
      const out = direct(A.page, 'resume-me.bin');
      await out.locator('.p2p-line', { hasText: 'Cancelled by the other device' }).waitFor({ timeout: 10000 });
      await B.page.waitForFunction(() => (window.__picker.files['resume-me.bin'] || {}).pending === 0, null, { timeout: 10000 });
      const before = await picked(B.page, 'resume-me.bin');
      const picks = await B.page.evaluate(() => window.__picker.picks);
      await B.page.evaluate(() => { window.__picker.delay = 0; });
      await inc.locator('button', { hasText: 'Try again' }).click();
      await statusOf(inc, 'Saved as resume-me.bin').waitFor({ timeout: 120000 });
      const saved = await picked(B.page, 'resume-me.bin');
      assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', 40 * 1024 * 1024, hash]);
      assert.strictEqual(saved.log[before.log.length], before.size, 'did not resume at the right place');
      assert.strictEqual(await B.page.evaluate(() => window.__picker.picks), picks, 'asked where to save again');
      await statusOf(out, 'Received by PC-B').waitFor({ timeout: 10000 });
      await dismissBoth('resume-me.bin');
    });

    await step('direct transfer: survives a dropped connection and carries on', async () => {
      await B.page.evaluate(() => { window.__picker.delay = 100; });
      const hash = await sendDirectFile('flaky-network.bin', 40 * 1024 * 1024);
      const inc = direct(B.page, 'flaky-network.bin');
      await inc.locator('button', { hasText: 'Save' }).click();
      await B.page.waitForFunction(() => (window.__picker.files['flaky-network.bin'] || {}).size >= 4 * 1048576, null, { timeout: 60000 });
      const pcs = await B.page.evaluate(() => window.__pcs.length);
      await A.page.evaluate(() => { for (const pc of window.__pcs) pc.close(); });
      await B.page.evaluate(() => { window.__picker.delay = 0; });
      await statusOf(inc, 'Saved as flaky-network.bin').waitFor({ timeout: 120000 });
      const saved = await picked(B.page, 'flaky-network.bin');
      assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', 40 * 1024 * 1024, hash]);
      assert.ok(await B.page.evaluate(() => window.__pcs.length) > pcs, 'did not reconnect');
      assert.strictEqual(saved.log.filter((at) => at === 0).length, 1, 'started over instead of resuming');
      await statusOf(direct(A.page, 'flaky-network.bin'), 'Received by PC-B').waitFor({ timeout: 10000 });
      await dismissBoth('flaky-network.bin');
    });

    await step('direct transfer without a save dialog: kept in browser storage, then downloaded', async () => {
      await B.page.evaluate(() => { delete window.showSaveFilePicker; });
      const before = await storedFiles(B.page);
      const hash = await sendDirectFile('no-dialog.bin', 3 * 1024 * 1024);
      const inc = direct(B.page, 'no-dialog.bin');
      const dlPromise = B.page.waitForEvent('download', { timeout: 90000 });
      await inc.locator('button', { hasText: 'Download' }).click();
      const dl = await dlPromise;
      assert.strictEqual(dl.suggestedFilename(), 'no-dialog.bin');
      const file = path.join(tmp, 'no-dialog-downloaded.bin');
      await dl.saveAs(file);
      assert.strictEqual(sha256(fs.readFileSync(file)), hash);
      await statusOf(inc, 'Saved to Downloads').waitFor({ timeout: 5000 });
      assert.strictEqual(await inc.locator('button', { hasText: 'Download again' }).count(), 1);
      const added = newFiles(before, await storedFiles(B.page));
      assert.deepStrictEqual(added.map((f) => [/^\d+-[0-9a-f]{8}\.bin$/.test(f.name), f.size]), [[true, 3 * 1024 * 1024]],
        'not in browser storage under a short name: ' + JSON.stringify(added));
      await statusOf(direct(A.page, 'no-dialog.bin'), 'Received by PC-B').waitFor({ timeout: 10000 });
      await dismissBoth('no-dialog.bin');
      await B.page.evaluate(() => { window.showSaveFilePicker = window.__picker.fn; });
    });

    await step('direct transfer on iPhone (iOS before 26): a worker writes the file, a tap downloads it', async () => {
      await B.page.evaluate(() => {
        delete window.showSaveFilePicker;
        window.__createWritable = FileSystemFileHandle.prototype.createWritable;
        delete FileSystemFileHandle.prototype.createWritable;
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
        });
      });
      const before = await storedFiles(B.page);
      let downloads = 0;
      const countDownload = () => { downloads++; };
      B.page.on('download', countDownload);
      try {
        const workerStarted = B.page.waitForEvent('worker', { predicate: (w) => w.url().endsWith('/js/opfs-worker.js'), timeout: 30000 });
        const hash = await sendDirectFile('iphone-video.mov', 3 * 1024 * 1024);
        const inc = direct(B.page, 'iphone-video.mov');
        await inc.locator('button', { hasText: 'Download' }).click();
        await workerStarted;
        await statusOf(inc, 'Tap Download to save it in the Files app').waitFor({ timeout: 90000 });
        await B.page.waitForTimeout(500);
        assert.strictEqual(downloads, 0, 'downloaded without a tap');
        const dlPromise = B.page.waitForEvent('download', { timeout: 30000 });
        await inc.locator('button', { hasText: 'Download' }).click();
        const dl = await dlPromise;
        assert.strictEqual(dl.suggestedFilename(), 'iphone-video.mov');
        const file = path.join(tmp, 'iphone-downloaded.mov');
        await dl.saveAs(file);
        assert.strictEqual(sha256(fs.readFileSync(file)), hash);
        const added = newFiles(before, await storedFiles(B.page));
        assert.deepStrictEqual(added.map((f) => [/^\d+-[0-9a-f]{8}\.mov$/.test(f.name), f.size]), [[true, 3 * 1024 * 1024]],
          'not in browser storage: ' + JSON.stringify(added));
        await statusOf(direct(A.page, 'iphone-video.mov'), 'Received by PC-B').waitFor({ timeout: 10000 });
        await dismissBoth('iphone-video.mov');
      } finally {
        B.page.off('download', countDownload);
        await B.page.evaluate(() => {
          FileSystemFileHandle.prototype.createWritable = window.__createWritable;
          delete navigator.userAgent;
          window.showSaveFilePicker = window.__picker.fn;
        });
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 0; });
      }
    });

    await step('direct transfer: a file too big for this browser says why', async () => {
      const errors = await B.page.evaluate(async () => {
        const tryOpen = () => window.ClipP2P.openSink('huge.mov', 3 * 1024 ** 3, '').then(() => 'opened', (e) => e.message);
        const quota = (q, u) => { navigator.storage.estimate = async () => ({ quota: q, usage: u }); };
        const picker = window.showSaveFilePicker;
        const createWritable = FileSystemFileHandle.prototype.createWritable;
        const worker = window.Worker;
        delete window.showSaveFilePicker;
        try {
          quota(2 * 1024 ** 3, 512 * 1024 ** 2);
          const noSpace = await tryOpen();
          quota(100 * 1024 ** 3, 0);
          delete FileSystemFileHandle.prototype.createWritable;
          delete window.Worker;
          return [noSpace, await tryOpen()];
        } finally {
          delete navigator.storage.estimate;
          FileSystemFileHandle.prototype.createWritable = createWritable;
          window.Worker = worker;
          window.showSaveFilePicker = picker;
        }
      });
      assert.match(errors[0], /^not enough free space\. This file needs 3\.0 GB and this browser can only use 1\.5 GB more/);
      assert.match(errors[1], /^this browser cannot save a file this big\. .*update iOS/);
    });

    // ---- The relay, for browsers that cannot connect directly. __blockDirect on
    // both pages stops direct connections; directWait makes B switch after 1.5 s.
    const pcCounts = () => Promise.all([A.page, B.page].map((p) => p.evaluate(() => window.__pcs.length)));

    await step('relay: when the browsers cannot connect directly, the file goes through the relay, encrypted end to end', async () => {
      await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 1; window.__blockDirect = true; });
      await B.page.evaluate(() => { window.CLIPSHARE_CONFIG.directWait = 1500; window.__blockDirect = true; window.__picker.delay = 200; });
      const begins = server.stats.rpc.clip_file_begin || 0;
      const before = Object.assign({}, server.stats.relay);
      // All zeros, so file bytes the relay could read would stand out (plainFrames).
      // Bigger than the sender's 16 MB window, so B stays on "Receiving" for a while.
      const size = 40 * 1024 * 1024;
      const hash = await sendDirectFile('relayed.bin', size, 0);
      const inc = direct(B.page, 'relayed.bin');
      await inc.locator('button', { hasText: 'Save' }).click();
      await statusOf(inc, 'Receiving through the relay, end-to-end encrypted').waitFor({ timeout: 30000 });
      const out = direct(A.page, 'relayed.bin');
      await statusOf(out, 'Sending through the relay, end-to-end encrypted').waitFor({ timeout: 10000 });
      await B.page.evaluate(() => { window.__picker.delay = 0; });
      await statusOf(inc, 'Saved as relayed.bin').waitFor({ timeout: 60000 });
      const saved = await picked(B.page, 'relayed.bin');
      assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', size, hash]);
      await statusOf(out, 'Received by PC-B').waitFor({ timeout: 10000 });
      const relay = server.stats.relay;
      assert.strictEqual(relay.connections - before.connections, 2, 'relay connections');
      assert.ok(relay.bytes - before.bytes >= size, 'the relay carried only ' + (relay.bytes - before.bytes) + ' bytes');
      assert.strictEqual(relay.plainFrames, before.plainFrames, 'the relay saw unencrypted file bytes');
      assert.strictEqual(server.stats.rpc.clip_file_begin || 0, begins, 'the file went through the server');
      await dismissBoth('relayed.bin');
    });

    await step('relay: a dropped relay connection resumes where it stopped, straight through the relay', async () => {
      try {
        await B.page.evaluate(() => { window.__picker.delay = 100; });
        const hash = await sendDirectFile('relay-drop.bin', 40 * 1024 * 1024);
        const inc = direct(B.page, 'relay-drop.bin');
        await inc.locator('button', { hasText: 'Save' }).click();
        await statusOf(inc, 'through the relay').waitFor({ timeout: 30000 });
        await B.page.waitForFunction(() => (window.__picker.files['relay-drop.bin'] || {}).size >= 4 * 1048576, null, { timeout: 60000 });
        const pcs = await pcCounts();
        const conns = server.stats.relay.connections;
        await fetch(url + '/__mock/relay?drop=1');
        await statusOf(inc, 'Reconnecting').waitFor({ timeout: 10000 });
        await B.page.evaluate(() => { window.__picker.delay = 0; });
        await statusOf(inc, 'Saved as relay-drop.bin').waitFor({ timeout: 120000 });
        const saved = await picked(B.page, 'relay-drop.bin');
        assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', 40 * 1024 * 1024, hash]);
        assert.strictEqual(saved.log.filter((at) => at === 0).length, 1, 'started over instead of resuming');
        assert.strictEqual(server.stats.relay.connections - conns, 2, 'did not reconnect through the relay');
        assert.deepStrictEqual(await pcCounts(), pcs, 'tried a direct connection again');
        await statusOf(direct(A.page, 'relay-drop.bin'), 'Received by PC-B').waitFor({ timeout: 10000 });
        await dismissBoth('relay-drop.bin');
      } finally {
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 0; window.__blockDirect = false; });
        await B.page.evaluate(() => { delete window.CLIPSHARE_CONFIG.directWait; window.__blockDirect = false; window.__picker.delay = 0; });
      }
    });

    await step('relay: an error while setting up the direct connection switches to the relay at once', async () => {
      try {
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 1; });
        // directWait is long, so only the setup error can move B to the relay in time.
        await B.page.evaluate(() => { window.CLIPSHARE_CONFIG.directWait = 60000; window.__failSetup = true; });
        const conns = server.stats.relay.connections;
        const hash = await sendDirectFile('setup-error.bin', 256 * 1024);
        const inc = direct(B.page, 'setup-error.bin');
        await inc.locator('button', { hasText: 'Save' }).click();
        await statusOf(inc, 'Saved as setup-error.bin').waitFor({ timeout: 20000 });
        const saved = await picked(B.page, 'setup-error.bin');
        assert.deepStrictEqual([saved.state, saved.size, saved.sha256], ['closed', 256 * 1024, hash]);
        assert.strictEqual(server.stats.relay.connections - conns, 2, 'did not go through the relay');
        await statusOf(direct(A.page, 'setup-error.bin'), 'Received by PC-B').waitFor({ timeout: 10000 });
        await dismissBoth('setup-error.bin');
      } finally {
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 0; });
        await B.page.evaluate(() => { delete window.CLIPSHARE_CONFIG.directWait; window.__failSetup = false; });
      }
    });

    // A page from before the relay sent offers and accepts without v and rl (and
    // accepts without r and k). sendAsOld strips them from what `page` sends.
    const sendAsOld = (page, type) => page.evaluate((t) => {
      const C = window.ClipCrypto;
      if (!window.__encryptJson) window.__encryptJson = C.encryptJson;
      C.encryptJson = (keys, msg, aad) => {
        if (aad === 'p2p' && msg && msg.t === t) {
          msg = Object.assign({}, msg);
          for (const k of ['v', 'rl', 'r', 'k', 'ro']) delete msg[k];
        }
        return window.__encryptJson(keys, msg, aad);
      };
    }, type);
    const sendAsNew = (page) => page.evaluate(() => {
      if (window.__encryptJson) window.ClipCrypto.encryptJson = window.__encryptJson;
      delete window.__encryptJson;
    });

    await step('relay: when the other device has an older PastePort open, both say which one to reload', async () => {
      try {
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 1; });
        // The sender is old, and the browsers cannot connect directly.
        await sendAsOld(A.page, 'offer');
        await B.page.evaluate(() => { window.__failSetup = true; });
        await sendDirectFile('old-sender.bin', 64 * 1024);
        let inc = direct(B.page, 'old-sender.bin');
        let out = direct(A.page, 'old-sender.bin');
        const reloadA = 'PC-A has an older version of PastePort open, so the relay can\'t be used. Reload PastePort on PC-A, then send the file again.';
        await inc.locator('.p2p-line', { hasText: reloadA }).waitFor({ timeout: 10000 });
        await inc.locator('button', { hasText: 'Save' }).click();
        await statusOf(inc, 'Stopped: Could not connect. ' + reloadA).waitFor({ timeout: 20000 });
        assert.doesNotMatch(await out.textContent(), /older version/);
        await inc.locator('button', { hasText: 'Dismiss' }).click();
        await inc.waitFor({ state: 'detached', timeout: 5000 });
        await out.locator('button', { hasText: 'Dismiss' }).click();
        await out.waitFor({ state: 'detached', timeout: 5000 });
        await sendAsNew(A.page);
        await B.page.evaluate(() => { window.__failSetup = false; });

        // The receiver is old. No direct connection forms, so A keeps connecting.
        await sendAsOld(B.page, 'accept');
        await A.page.evaluate(() => { window.__blockDirect = true; });
        await B.page.evaluate(() => { window.__blockDirect = true; window.CLIPSHARE_CONFIG.directWait = 60000; });
        await sendDirectFile('old-receiver.bin', 64 * 1024);
        inc = direct(B.page, 'old-receiver.bin');
        out = direct(A.page, 'old-receiver.bin');
        await inc.locator('button', { hasText: 'Save' }).click();
        await out.locator('.p2p-line', { hasText: 'PC-B has an older version of PastePort open, so the relay can\'t be used. Reload PastePort on PC-B, then accept the file again.' }).waitFor({ timeout: 10000 });
        await statusOf(inc, 'Connecting to PC-A').waitFor({ timeout: 5000 });
        assert.doesNotMatch(await inc.textContent(), /older version/);
        await out.locator('button', { hasText: 'Cancel' }).click();
        await statusOf(inc, 'Cancelled by the sender').waitFor({ timeout: 10000 });
        await dismissBoth('old-receiver.bin');
      } finally {
        await sendAsNew(A.page);
        await sendAsNew(B.page);
        await A.page.evaluate(() => { window.CLIPSHARE_CONFIG.p2pMinSize = 0; window.__blockDirect = false; });
        await B.page.evaluate(() => { delete window.CLIPSHARE_CONFIG.directWait; window.__blockDirect = false; window.__failSetup = false; });
      }
    });

    await step('clear room empties both feeds', async () => {
      A.page.once('dialog', (d) => d.accept());
      await A.page.click('#settings-btn');
      await A.page.click('#clear-btn');
      await A.page.click('#settings button[value="close"]');
      await A.page.waitForFunction(() => document.querySelectorAll('#items .item').length === 0);
      await A.page.waitForSelector('#empty:not([hidden])');
      await B.page.waitForFunction(() => document.querySelectorAll('#items .item').length === 0, null, { timeout: 5000 });
    });

    await step('no page errors or CSP violations', async () => {
      const relevant = pageErrors.filter((e) => !/Failed to load resource|WebSocket connection to/.test(e));
      assert.deepStrictEqual(relevant, []);
    });
  } finally {
    await browser.close().catch(() => {});
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    const failed = results.filter((r) => !r.ok).length;
    console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
    if (pageErrors.length) console.log('page errors:\n  ' + pageErrors.join('\n  '));
    process.exitCode = failed ? 1 : 0;
  }
}

main().catch((e) => {
  console.error(e && e.message ? '' : e);
  process.exitCode = 1;
});
