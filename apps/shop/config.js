// Tosell shop configuration.
// Fill these values from your Supabase project:
//   Project Settings → API → Project URL / anon public key.
// The anon key is safe to expose ONLY because RLS is enabled.
// Never put the service_role key here.
window.TOSELL_CONFIG = {
  supabaseUrl: 'https://xunyfuqfzfaujwrxvbgv.supabase.co',
  supabaseAnonKey: 'sb_publishable_bFdcDNDcIpdn8t3dam4vtw_9D9dXOnx',
  // Optional. Leave empty to use the first active store.
  storeId: '',
  // Optional Cloudflare Turnstile site key (server verification is a later step).
  turnstileSiteKey: ''
};
