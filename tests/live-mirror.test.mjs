import test from 'node:test';
import assert from 'node:assert/strict';
import { prefixedKv, livePost } from '../worker/live-mirror.js';

test('prefixedKv：讀寫自動加前綴、list 回來的 name 拿掉前綴；同一個 KV 回同一個物件', async () => {
  const m = new Map([['open-pos:A:long', '1'], ['live:open-pos:B:short', '2']]);
  const kv = {
    get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '' } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
  };
  const live = prefixedKv(kv, 'live:');
  assert.equal(prefixedKv(kv, 'live:'), live);
  assert.deepEqual((await live.list({ prefix: 'open-pos:' })).keys.map((k) => k.name), ['open-pos:B:short']);
  assert.equal(await live.get('open-pos:B:short'), '2');
  assert.equal(await live.get('open-pos:A:long'), null, 'Demo 的部位真錢看不到');
  await live.put('x', '3');
  assert.equal(m.get('live:x'), '3');
  await live.delete('x');
  assert.ok(!m.has('live:x'));
});

test('livePost：大方向只翻轉沒平倉 → 真錢不重複推；有平倉才推、標題加 💰真錢', async () => {
  const sent = [];
  const post = livePost(async (env, p) => sent.push(p));
  await post({}, { embeds: [{ title: '🧭 大方向：空', description: 'BTC 4h 超級趨勢翻空：之後 8 個策略只開空單' }] });
  assert.equal(sent.length, 0);
  await post({}, { embeds: [{ title: '🧭 大方向：空', description: '平掉反方向的單：SOL 多' }] });
  assert.equal(sent[0].embeds[0].title, '💰真錢｜🧭 大方向：空');
});
