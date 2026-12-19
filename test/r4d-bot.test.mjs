// status bot: the heartbeat comes from whichever watcher is connected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the heartbeat comes from the first connected watcher', async () => {
  const { heartbeatSender } = await import('../bot/helpers.mjs');
  const a = { name: 'a', gatewayUp: false, fatal: 4014 };
  const b = { name: 'b', gatewayUp: true, fatal: null };
  const c = { name: 'c', gatewayUp: true, fatal: null };
  assert.equal(heartbeatSender([a, b, c]), b);
  assert.equal(heartbeatSender([{ gatewayUp: false }, { gatewayUp: true, fatal: 4004 }]), null);
  assert.equal(heartbeatSender([]), null);
});

test('render sets the site the heartbeat goes to', () => {
  const y = readFileSync(new URL('../render.yaml', import.meta.url), 'utf8');
  assert.match(y, /- key: SLATE_SITE_URL\n\s+value: https:\/\/useslate\.net/);
});
