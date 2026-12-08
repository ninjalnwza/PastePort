// Vercel Cron calls this once a day (see "crons" in vercel.json). A free
// Supabase project is paused after a week without requests; this keeps it
// awake, and the call also lets the database clean up expired items when
// nobody has used the app for a while. It clears an empty dummy room, so it
// changes nothing else.
'use strict';

const fs = require('fs');
const path = require('path');

function readConfig() {
  const src = fs.readFileSync(path.join(process.cwd(), 'web', 'config.js'), 'utf8');
  const get = (name) => {
    const m = src.match(new RegExp(name + '\\s*:\\s*[\'"]([^\'"]+)[\'"]'));
    return m ? m[1] : '';
  };
  return { url: get('supabaseUrl').replace(/\/+$/, ''), key: get('supabaseKey') };
}

async function ping(url, key) {
  const headers = { 'Content-Type': 'application/json', apikey: key };
  if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key;
  let error = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(url + '/rest/v1/rpc/clip_clear', {
        method: 'POST', headers, body: JSON.stringify({ p_room: '0'.repeat(64) }), signal: AbortSignal.timeout(8000),
      });
      const text = await r.text();
      if (r.ok) return '';
      error = 'HTTP ' + r.status + ': ' + text.slice(0, 300);
    } catch (e) {
      error = String((e && e.message) || e);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  return error;
}

module.exports = async (req, res) => {
  let error;
  try {
    const { url, key } = readConfig();
    error = url && key ? await ping(url, key) : 'web/config.js has no Supabase URL or key';
  } catch (e) {
    error = String((e && e.message) || e);
  }
  res.statusCode = error ? 502 : 200;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(error ? { ok: false, error } : { ok: true }));
};
