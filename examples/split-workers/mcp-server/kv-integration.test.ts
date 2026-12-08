// Non-production integration test: IdempotencyStore against Miniflare's local KV (no network, no Cloudflare account).
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdempotencyStore, _resetLocalLocks } from './idempotency';

let mf: Miniflare;
let kv: any;
beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("") } }',
    compatibilityDate: '2026-07-29',
    kvNamespaces: ['UPLOAD_IDEMPOTENCY'],
  });
  kv = await mf.getKVNamespace('UPLOAD_IDEMPOTENCY');
});
afterAll(() => mf.dispose());

it('claim -> complete -> later isolate sees done (real local KV)', async () => {
  const s = new IdempotencyStore(kv, Date.now);
  const c = await s.claim('UC1', 'k1');
  expect(c.status).toBe('claimed');
  await s.complete('UC1', 'k1', (c as any).owner, 'VID1');
  _resetLocalLocks();
  expect(await new IdempotencyStore(kv, Date.now).claim('UC1', 'k1')).toEqual({ status: 'done', videoId: 'VID1' });
  const { value } = await kv.getWithMetadata('idem:UC1:k1');
  expect(JSON.parse(value).videoId).toBe('VID1');
  const list = await kv.list({ prefix: 'idem:UC1:k1' });
  expect(list.keys[0].expiration).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
});
it('concurrent claims from separate isolates: exactly one wins', async () => {
  // Each claim clears the in-isolate lock first, so only the KV layer arbitrates.
  const results: any[] = [];
  const claims = await Promise.all(
    Array.from({ length: 8 }, async () => {
      _resetLocalLocks();
      return new IdempotencyStore(kv, Date.now, () => new Promise((r) => setTimeout(r, 50))).claim('UC1', 'race');
    })
  );
  results.push(...claims);
  expect(results.filter((r) => r.status === 'claimed').length).toBe(1);
});
it('release frees the key; in-progress TTL is 2 h', async () => {
  _resetLocalLocks();
  const s = new IdempotencyStore(kv, Date.now);
  const c: any = await s.claim('UC1', 'k2');
  const list = await kv.list({ prefix: 'idem:UC1:k2' });
  expect(list.keys[0].expiration).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000) + 7200);
  await s.release('UC1', 'k2', c.owner);
  expect(await kv.get('idem:UC1:k2')).toBeNull();
});
