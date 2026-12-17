// PastePort configuration.
// Fill in your Supabase project's values: Supabase Dashboard > Project Settings > API Keys / Data API.
// The publishable key is safe to put here. Never put a secret key or service_role key in this file.
window.CLIPSHARE_CONFIG = window.CLIPSHARE_CONFIG || {
  supabaseUrl: 'https://qmsekyxtyjoqgajpafug.supabase.co',
  supabaseKey: 'sb_publishable_rnprE8ai3CJGlmcmtn8V5A_NCIdOmIW',
  // Relay for direct transfers the networks block (relay/ in the repo). Also in connect-src in vercel.json.
  relayUrl: 'wss://pasteport-relay.ninjalnwza.workers.dev',
};
