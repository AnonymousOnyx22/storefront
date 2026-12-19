// preload for preflight.test.mjs (node --import): fakes the provider apis and
// the dns lookups so `preflight --live` runs with no network.
// FAKE_PAYPAL_EVENTS is a comma list of the webhook's subscribed events.
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';

dns.resolve = async name => (name.startsWith('send.') ? [['v=spf1 include:amazonses.com ~all']]
  : name.startsWith('_dmarc.') ? [['v=DMARC1; p=quarantine']] : [['p=MIGfMA0']]);
syncBuiltinESMExports();

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async url => {
  const u = new URL(String((url && url.url) || url));
  if (u.hostname === 'api.resend.com') return json({ data: [{ name: 'useslate.net', status: 'verified' }] });
  if (u.hostname === 'api.nowpayments.io') return json({ message: 'OK' });
  if (u.pathname === '/v1/oauth2/token') return json({ access_token: 'fake' });
  if (u.pathname.startsWith('/v1/notifications/webhooks/')) {
    return json({
      url: 'https://useslate.net/.netlify/functions/payment-webhook',
      event_types: String(process.env.FAKE_PAYPAL_EVENTS || '').split(',').filter(Boolean).map(name => ({ name })),
    });
  }
  return new Response('', { status: 404 });
};
