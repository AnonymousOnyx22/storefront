// the env vars each payment provider needs before it can take a sale end to
// end. shared by payments.mjs (configured()) and scripts/preflight.mjs, so the
// preflight can never call a provider live while checkout skips it, or the
// other way round. no imports on purpose: preflight loads this without
// node_modules.
export const PROVIDER_ENV = {
  // the webhook id is required: without it every paypal callback fails
  // verification and buyers pay without getting a key.
  paypal: ['PAYPAL_CLIENT_ID', 'PAYPAL_SECRET', 'PAYPAL_WEBHOOK_ID'],
  // off until its signing is built: PAYOP_ENABLED=1 is the explicit opt-in.
  payop: ['PAYOP_PUBLIC_KEY', 'PAYOP_SECRET', 'PAYOP_ENABLED'],
  // the ipn secret is required for the same reason.
  nowpayments: ['NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET'],
  cryptomus: ['CRYPTOMUS_MERCHANT', 'CRYPTOMUS_KEY'],
};

export const providerReady = (id, env = process.env) =>
  Boolean(PROVIDER_ENV[id] && PROVIDER_ENV[id].every(k => String(env[k] || '').trim()));
