# PastePort

Copy on one computer, paste on the other. PastePort is a small web app (nothing to
install) that links two computers through a **room**. Whatever you paste, type or
drop on one computer shows up on the other, already on the clipboard, ready to
paste. No more emailing things to yourself.

**Live site:** https://pasteport.vercel.app (Vercel project `pasteport`). The old address,
https://clipshare-two.vercel.app, redirects there.

```
 Computer A (host)                  Supabase                  Computer B (joiner)
 browser / installed app  ──HTTPS + WebSocket──▶  relay  ◀──HTTPS + WebSocket──  browser / installed app
                                   (stores only encrypted data)
```

Both computers only make outgoing HTTPS/WebSocket connections, so it works across
different networks, VPNs and firewalls. No LAN, port forwarding or admin rights needed.
Files over 250 MB are the exception: they go [directly from one browser to the
other](#big-files-direct-transfer), or through an end-to-end encrypted relay when the
networks don't allow that, and are never stored on the server.

## Using it

1. On computer A open the site and click **Create room**. You get a code like `7KQ2M-9XD4P`
   and a QR code.
2. On computer B open the same site, type the code and click **Join**.
   On a phone, scan the QR code with the camera app instead; the link opens the room
   directly. The code, the QR code and the invite link are also under **Invite** in the
   top bar.
3. Send something from either side:
   - press **Ctrl+V** anywhere on the page: text, formatted text, screenshots, and files
     copied in File Explorer (Chrome/Edge)
   - type in the box and press **Enter** (Shift+Enter for a new line)
   - drop files on the page or click the paperclip. Files up to 250 MB go through the
     server; bigger ones go [directly](#big-files-direct-transfer). Zip folders first.
   - click **Send clipboard**
4. On the other computer text and images are put on the clipboard automatically, so
   just press Ctrl+V in any program. Files are downloaded automatically (direct transfers
   wait until you accept them). Everything also
   stays in the room's feed with Copy / Download / Delete buttons.

**Browser limitation:** a web page may only write to the clipboard while its window is
focused. If PastePort is in the background when something arrives, the title and a banner
tell you, and the item is copied as soon as you switch to the PastePort window (Alt+Tab).

Tips:

- Install it as an app (the **Install as app** button on the start page, or the browser
  menu) so it has its own window and taskbar icon. Keep it open on both computers.
- The room is remembered: reopening the app goes straight back into it.
- Phones work too, and more than two devices can be in the same room. Phone browsers are stricter
  about the clipboard, especially on iPhone: if something received isn't on the
  clipboard, tap its **Copy** button.
- Settings (gear icon):
  - device name
  - auto-copy received text/images (on)
  - auto-download received files (on)
  - **send my clipboard automatically when I switch to this window** (off). With this on,
    the flow is: copy in any program, Alt+Tab to PastePort, done.
  - desktop notifications
  - delete everything in the room
- Status in the top bar:
  - **Live**: changes arrive instantly.
  - **Connected (polling)**: WebSockets are blocked on this network, so the app checks
    every few seconds instead. Everything still works, just with a short delay.

## Big files: direct transfer

Files over 250 MB are not uploaded. They go straight from one browser to the other
(WebRTC), or through the [relay](#optional-relay-for-direct-transfers) when the networks
don't allow that, so there is no size limit and nothing is stored on the server.

1. Send the file as usual. Its card says **Waiting for *device* to accept**.
2. On the other device click **Save…** and choose where to put it, or **Decline**. (Browsers
   without a save dialog show **Download** instead.) The file is written to disk as it
   arrives, so even very big files don't fill up memory.
3. Keep PastePort open on both devices until the sender's card says **Received by …**.
   The cards show the speed and the time left. Leaving the room or closing the page asks
   first.

Good to know:

- If the connection drops (Wi-Fi change, VPN reconnect), it reconnects by itself and
  carries on where it stopped. If it gives up, **Try again** on the receiving side resumes
  the file instead of starting over.
- Receive with **Chrome or Edge on a computer**: they save straight into the folder you
  pick. Other browsers (Firefox, Safari, phones) keep the file in the browser's own storage
  first and then download it, so they need free space for it twice; where that isn't
  possible, the limit is 1 GB.
- **On iPhone or iPad** (iOS 15.2 or later, in Safari or Chrome, not a private window or an
  app's built-in browser): tap **Download** to accept and keep the page open with the screen
  on. When it finishes, tap **Download** again and the file goes to the Files app
  (Downloads). For big files, set Downloads to **On My iPhone** in Safari's settings so it
  doesn't use iCloud Drive.
- The speed depends on the network between the two devices. Security software that
  inspects network traffic, common on company laptops, can slow it down a lot.
- The handshake goes through the room's encrypted channel, so only devices with the room
  code can connect, and WebRTC encrypts the file data on the way (DTLS).
- A direct connection needs the devices to reach each other: the same Wi-Fi or LAN, or
  most home connections. Some company and mobile networks block that. If the site has a
  [relay](#optional-relay-for-direct-transfers), the browsers then switch to it by
  themselves and the cards say **through the relay, end-to-end encrypted**; the speed then
  depends on both devices' internet connections. Without a relay the card says
  **Could not connect**: set one up, or split the file into parts under 250 MB (for
  example with 7-Zip) and send those.
- To send smaller files directly too, add `p2pMinSize: 50 * 1024 * 1024` (bytes) to
  `web/config.js`.

## One-time setup

You need a free [Supabase](https://supabase.com) project (the relay and database) and a
static host for the `web` folder. [Vercel](https://vercel.com) is configured here.

### 1. Supabase

1. Create a project (choose the region closest to you).
2. Open **SQL Editor > New query**, paste the whole of [`supabase/setup.sql`](supabase/setup.sql)
   and click **Run**. It is safe to run again, for example after changing the limits.
3. Get two values. The **Connect** button at the top of the dashboard, or **Project Settings**,
   shows both:
   - **Project URL**: `https://<project-ref>.supabase.co`
   - **Publishable key** (`sb_publishable_...`) from **Project Settings > API Keys**.
     The legacy `anon` key also works.
4. Put them in [`web/config.js`](web/config.js):

   ```js
   window.CLIPSHARE_CONFIG = window.CLIPSHARE_CONFIG || {
     supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co',
     supabaseKey: 'sb_publishable_...',
   };
   ```

   The publishable key is meant to be public. **Never** put a secret / `service_role` key
   in this file.

Instant updates use Supabase Realtime (broadcast and presence on public channels). If
the status stays on "Connected (polling)" on every network, check that public channels
are allowed in the project's Realtime settings. That is the default.

### 2. Deploy the website (Vercel)

[`vercel.json`](vercel.json) publishes only the `web` folder (there is no build step)
and adds security headers, including a strict Content-Security-Policy. It also sets up a
daily [Vercel Cron Job](https://vercel.com/docs/cron-jobs) that calls
[`api/keepalive.js`](api/keepalive.js). Free Supabase projects are paused after a week
without requests, and this keeps yours awake even when nobody uses the app.

Option A, with the CLI from the project folder:

```powershell
# Only needed behind a TLS-inspecting proxy, so Node trusts the corporate root CA:
$env:NODE_OPTIONS = '--use-system-ca'
npx vercel deploy --prod
```

The first deploy links the folder to a Vercel project (saved in `.vercel/`). Vercel
project names must be lowercase, so if it complains about the name (for example when the
folder is called `PastePort`), run `npx vercel deploy --prod --project pasteport` once.

Option B: push the repository to GitHub, then **Add New > Project** on vercel.com
and import it. Keep the framework preset at *Other* and leave the root directory as the
repository root.

Open the resulting `https://<name>.vercel.app` on both computers. Any other static
host that serves `web/` over HTTPS also works. HTTPS is required for the clipboard API
and for installing as an app. Other hosts won't apply the `vercel.json` headers or run
the keep-alive, though.

If you use a custom Supabase domain, add it to `connect-src` in `vercel.json`.

### Optional: relay for direct transfers

Many company and mobile networks don't let two browsers connect directly, so big files
stop with **Could not connect**. The relay fixes that: a small Cloudflare Worker
([`relay/`](relay/src/index.js)) that passes the data between the two browsers. It runs
on the free Workers plan, which needs no credit card.

1. Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up).
2. Deploy the Worker:

   ```powershell
   cd relay
   npx wrangler login    # opens the browser to give wrangler access to your account
   npx wrangler deploy
   ```

   If it asks, pick a `workers.dev` subdomain. It prints the Worker's address, for example
   `https://pasteport-relay.<subdomain>.workers.dev`.
3. Add that address to [`web/config.js`](web/config.js), with `wss://` instead of
   `https://`:

   ```js
   relayUrl: 'wss://pasteport-relay.<subdomain>.workers.dev',
   ```

4. Add the same `wss://` address to `connect-src` in `vercel.json`, then redeploy the site.
5. If your site's address isn't `https://pasteport.vercel.app`, put yours in
   `ALLOWED_ORIGINS` in [`relay/wrangler.toml`](relay/wrangler.toml) and run
   `npx wrangler deploy` again.

The browsers try a direct connection first and switch to the relay when that fails or
hasn't worked within 10 seconds. Both devices need a page that knows the relay: a page
opened before it was set up can't use it, so the cards name the device to reload.
Everything they send through it is encrypted end to end
with a new key for every transfer, which the relay never sees, and it stores nothing.
The free plan's daily limits (100,000 Durable Object requests and 13,000 GB-s) are
enough for dozens of 3 GB files a day. When they are used up, the relay stops until the
next day; nothing is charged. `ALLOWED_ORIGINS` keeps other websites from using the relay,
but not other programs, so at worst someone could use up a day's free limits.

### Optional: TURN server for direct transfers

[`api/turn.js`](api/turn.js) tells the browsers which servers help them find each other.
By default that is public STUN servers, which is enough when the devices can reach each
other. Instead of, or as well as, the relay above, you can add a TURN server (Cloudflare
Realtime TURN, which needs a payment method on the Cloudflare account):

1. In the Cloudflare dashboard go to **Realtime > TURN Server** and create a TURN key.
   Save the key ID and the secret (it is shown only once).
2. Add them to the Vercel project as environment variables, then redeploy:

   ```powershell
   npx vercel env add CF_TURN_KEY_ID production         # the key ID
   npx vercel env add CF_TURN_KEY_API_TOKEN production  # the secret
   npx vercel deploy --prod
   ```

The browsers use TURN only when they can't connect directly. Data through it stays
encrypted, so Cloudflare only sees ciphertext. Cloudflare charges $0.05 per GB after the
first 1,000 GB a month. The endpoint has no login, so anyone who finds it can get relay
credentials; keep an eye on the usage in the Cloudflare dashboard.

## Security and privacy

- **End-to-end encrypted.** The room code never leaves your computers. Each browser derives
  the keys from the code:
  - PBKDF2-SHA256, 200,000 iterations, gives a master key.
  - From that: a room id, an AES-256 key and an HMAC-SHA256 key.
  - Every item and file chunk is encrypted (AES-256-CBC + HMAC-SHA256, encrypt-then-MAC)
    before upload.
  - Supabase only ever sees the room id (a hash) and ciphertext.
- **Big files go directly.** Files over 250 MB never reach the server. The browsers
  connect to each other (WebRTC, encrypted with DTLS) after a handshake through the room's
  encrypted channel, so only devices with the room code can take part. Through the
  [relay](#optional-relay-for-direct-transfers), the data is encrypted end to end
  (AES-256-GCM) with a new key for every transfer, sent inside the room's encrypted
  channel, so the relay only passes on ciphertext.
- **The code is the password.** Anyone with the code or invite link can read and post in
  the room. Codes are 10 random characters (about 50 bits). To rotate, leave the room
  and create a new one.
- **The database is locked down.** Tables live in a private schema that the API cannot
  read. Browsers can only call the `clip_*` functions, which validate sizes and room ids.
- **Data expires.** Items are deleted after 72 hours. **Delete** removes an item for
  both computers right away, and **Delete everything in this room** clears it.
- **Check your organisation's policy** before sending work data through third-party
  cloud services, even encrypted ones.

## Limits

Defaults, set in `clipshare.limits()` in `setup.sql` (edit and re-run to change):

| Limit | Default |
|---|---|
| Retention | 72 hours |
| Text item | 2 MB (encrypted size) |
| File | 250 MB (bigger files go [directly](#big-files-direct-transfer), with no limit) |
| Storage per room | 300 MB |
| Storage for all rooms | 300 MB |
| Disk space for files, including deleted data not yet reclaimed | 350 MB (the free database is 500 MB) |

When a quota is full, the oldest finished items are removed to make room. A new file only
replaces items that are at least 5 minutes old, so the other computer has time to
download them. Until then, and until the database has really freed the space, the upload
shows **Waiting for space on the server...** and then starts by itself. With 250 MB files
that means one big file at a time, and a few minutes' wait before the next one. Text never
waits. Uploads that stop for 15 minutes are cleaned up. Removed and expired data
disappears from the app at once; the database frees its space bit by bit as the app is used.

The free Supabase plan includes 5 GB of downloads (egress) a month, which is about 15
downloads of a 250 MB file.

Free Supabase projects are paused after a week without requests. The keep-alive job
prevents that. If the project is paused anyway (the app suddenly can't connect), click
**Restore project** in the Supabase dashboard; the data and setup are kept.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Backend not configured" | Fill in `web/config.js` and redeploy. |
| "Invalid API key" / 401 errors | Use the project URL and the *publishable* (or anon) key of the same project. |
| Errors about missing `clip_*` functions | Run `supabase/setup.sql` in the SQL Editor. |
| "Could not send: canceling statement due to statement timeout" | Run the latest `supabase/setup.sql` in the SQL Editor. Older versions freed expired files all at once, which could take longer than Supabase allows. |
| A file stays on "Waiting for space on the server..." | Normal after another big file: it starts by itself once there is space, usually within a few minutes. It gives up after 30 minutes; delete old files in the room to make space sooner. |
| Nothing connects, every request fails | The Supabase project was paused. Restore it in the Supabase dashboard. |
| Always "Connected (polling)" | WebSockets are blocked by a proxy/firewall, or public Realtime channels are disabled. It still works, with a few seconds of delay. |
| Received text isn't on the clipboard | Switch to the PastePort window. Browsers only allow clipboard writes in a focused window. |
| "Send clipboard" / auto-send does nothing | Allow the browser's clipboard permission for the site (lock icon in the address bar). |
| A big file says **could not connect directly** | The networks block direct connections between the devices. Set up the [relay](#optional-relay-for-direct-transfers), put both on the same Wi-Fi, or split the file into parts under 250 MB. If the site already has a relay, one device still has a page from before it: reload PastePort on both (on iPhone, close the tab or swipe the Home Screen app away first). |
| A big file says **has an older version of PastePort open** | The devices run different versions, so they can't use the relay. Reload PastePort on the device it names (on iPhone, close the tab or swipe the Home Screen app away first), then send or accept the file again. |
| A big file says **could not connect, directly or through the relay** | Check that both devices are online and try again. If it keeps happening, check `relayUrl` in `web/config.js`, the relay address in `connect-src` in `vercel.json` and `ALLOWED_ORIGINS` in `relay/wrangler.toml` (the browser console shows which one is blocking), or the free plan's daily limits were used up. |
| A big file is slow | Direct transfers go as fast as the network between the devices allows. Security software that inspects traffic can slow them down a lot. |
| "Could not save: this browser cannot save a file this big" | Open the room in Safari, Chrome or Edge, not in a private window or an app's built-in browser (LINE, Facebook...), and update the browser. On iPhone or iPad it needs iOS 15.2 or later. |
| "Could not save: not enough free space" | Free up space on the receiving device: it needs room for the file twice (except Chrome or Edge on a computer). |

## Project layout

```
web/                 the app: static HTML/CSS/JS, installable (PWA)
  config.js          your Supabase URL + publishable key
  js/crypto.js       room-code key derivation and encryption
  js/backend.js      Supabase RPC + Realtime client, sync, chunked file transfer
  js/app.js          UI, clipboard, paste/drop, settings
  js/p2p.js          direct browser-to-browser transfers for big files (WebRTC)
  js/opfs-worker.js  writes received big files into browser storage where only workers can (iPhone, iPad)
  js/qr.js           QR code generator for the invite link
supabase/setup.sql   database schema, functions, limits, permissions
api/keepalive.js     daily Vercel Cron job that keeps the Supabase project awake
api/turn.js          STUN/TURN servers for direct transfers
relay/               optional Cloudflare Worker that relays direct transfers the networks block
vercel.json          publishing, security headers, the keep-alive schedule
tests/               automated tests and a local mock backend
```

The app was first called ClipShare. Internal names (the `clipshare` database schema,
`CLIPSHARE_CONFIG`, the encryption salt, Realtime topics and browser storage keys) keep
that name so existing rooms and setups keep working.

## Development and tests

Needs Node.js 20+ (tested with Node 24) and Google Chrome (or Edge). The tests use the
installed browser, so nothing large is downloaded.

```powershell
cd tests
npm install
npm test            # all of the below
npm run test:crypto # crypto test vectors
npm run test:qr     # QR encoder vs. the qrcode package, every symbol decoded with jsQR
npm run test:sql    # setup.sql on real PostgreSQL (PGlite, in-process)
npm run e2e         # two browser "computers" and a phone against the in-memory mock backend, including direct and relayed transfers
npm run e2e:pg      # the same, against the real setup.sql running in PGlite
```

`npm run relay` tests the relay Worker in the local Workers runtime. It isn't part of
`npm test` because it needs wrangler: it runs `npx wrangler`, or the one in the `WRANGLER`
environment variable.

The e2e test runs under the CSP from `vercel.json`. Set `HEADED=1` to watch it, or
`PW_CHANNEL=msedge` to use Edge.

To check a deployment against its real Supabase project:

```powershell
npm run live -- https://pasteport.vercel.app
```

It reads the Supabase URL and key from the site's `config.js`, checks that `setup.sql` is
installed, that Realtime works and that `api/turn` answers. Then two browser "computers"
exchange text and a 2.5 MB file in a new random room, an emulated phone joins it by its
QR code, and a 3 MB file goes directly from one browser to the other. If `config.js` has
a `relayUrl`, another 3 MB file goes through the relay. The room is cleared at the end. Behind a TLS-inspecting proxy, set
`$env:NODE_OPTIONS = '--use-system-ca'` first.

To try the app locally without a Supabase project:

```powershell
cd tests
npm run mock        # http://127.0.0.1:8787, in-memory backend
npm run mock:pg     # same, backed by the real setup.sql in PGlite
```

Open it in two windows (for example a normal and a private window) to play both computers.

## License

[MIT](LICENSE)
