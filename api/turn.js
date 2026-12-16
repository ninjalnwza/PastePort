// ICE servers for direct (browser to browser) transfers, see web/js/p2p.js.
// Without configuration it returns public STUN servers, which is enough when
// the two devices can reach each other directly (most home and office Wi-Fi).
// With a Cloudflare Realtime TURN key (environment variables CF_TURN_KEY_ID
// and CF_TURN_KEY_API_TOKEN) it also returns short-lived TURN credentials, so
// transfers work through networks that block direct connections. TURN traffic
// is billed by Cloudflare after the free allowance; see README.
'use strict';

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const TTL = 4 * 3600;

async function cloudflare(id, token) {
  const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(id)
    + '/credentials/generate-ice-servers', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TTL }),
    signal: AbortSignal.timeout(5000),
  });
  if (r.status !== 200 && r.status !== 201) throw new Error('HTTP ' + r.status);
  const body = await r.json();
  let list = body && body.iceServers;
  if (list && !Array.isArray(list)) list = [list];
  if (!Array.isArray(list)) throw new Error('no iceServers in the response');
  const out = [];
  for (const s of list) {
    if (!s || !s.urls) continue;
    // Browsers block port 53, so those URLs would only slow down connecting.
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls])
      .filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    const entry = { urls };
    if (s.username) entry.username = s.username;
    if (s.credential) entry.credential = s.credential;
    out.push(entry);
  }
  if (!out.length) throw new Error('no usable ICE servers');
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  // Browsers only get credentials for the app itself, not for other sites.
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: 'forbidden' }));
    return;
  }
  const id = process.env.CF_TURN_KEY_ID;
  const token = process.env.CF_TURN_KEY_API_TOKEN;
  let body = { iceServers: STUN, turn: false };
  if (id && token) {
    try {
      body = { iceServers: await cloudflare(id, token), turn: true };
    } catch (e) {
      console.error('TURN credentials failed:', (e && e.message) || e);
      body = { iceServers: STUN, turn: false, error: 'TURN unavailable' };
    }
  }
  res.statusCode = 200;
  res.end(JSON.stringify(body));
};
