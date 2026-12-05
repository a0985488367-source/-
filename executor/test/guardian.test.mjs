import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';

process.env.EXECUTOR_HMAC_SECRET ??= 'x'.repeat(40);
process.env.BYBIT_API_KEY ??= 'k'; process.env.BYBIT_API_SECRET ??= 's';
const { verifyGithubOidc, handleGuardianPositions, _resetJwks } = await import('../src/guardian.js');

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims, kid = 'k1') {
  const h = b64({ alg: 'RS256', kid }), p = b64(claims);
  const sig = createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}
const now = Date.now(), t = Math.floor(now / 1000);
const good = { iss: 'https://token.actions.githubusercontent.com', aud: 'guardian-readonly', repository: 'a0985488367-source/guardian-private', exp: t + 300, nbf: t - 10 };
const jwksFetch = async (u) => { assert.match(String(u), /token\.actions\.githubusercontent\.com\/\.well-known\/jwks$/); return new Response(JSON.stringify({ keys: [jwk] })); };

test('OIDC：只接受 guardian-private、audience guardian-readonly、簽章正確、沒過期', async () => {
  _resetJwks();
  assert.equal((await verifyGithubOidc(jwt(good), { fetchImpl: jwksFetch, now })).repository, 'a0985488367-source/guardian-private');
  for (const [bad, why] of [[{ ...good, repository: 'a0985488367-source/-' }, /repository/], [{ ...good, aud: 'x' }, /audience/], [{ ...good, exp: t - 1 }, /expired/], [{ ...good, iss: 'https://evil' }, /issuer/]]) {
    await assert.rejects(verifyGithubOidc(jwt(bad), { fetchImpl: jwksFetch, now }), why);
  }
  const forged = jwt(good).split('.'); forged[1] = b64({ ...good, repository: 'a0985488367-source/guardian-private', exp: t + 9999 });
  await assert.rejects(verifyGithubOidc(forged.join('.'), { fetchImpl: jwksFetch, now }), /signature/);
  await assert.rejects(verifyGithubOidc(jwt(good, 'other'), { fetchImpl: jwksFetch, now }), /kid/);
});

function fakeRes() {
  const r = { status: 0, body: null };
  r.writeHead = (s) => { r.status = s; return r; };
  r.end = (b) => { r.body = JSON.parse(b); };
  return r;
}

test('/guardian/positions：身分不對 → 401；唯讀金鑰才查；只回交易對和多空', async () => {
  _resetJwks();
  process.env.BYBIT_READ_API_KEY = 'rk'; process.env.BYBIT_READ_API_SECRET = 'rs';
  const real = globalThis.fetch;
  const bybitCalls = [];
  let readOnly = 1;
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u);
    if (url.includes('githubusercontent')) return jwksFetch(u);
    bybitCalls.push({ url, method: init.method || 'GET', key: init.headers?.['X-BAPI-API-KEY'] });
    if (url.includes('/v5/user/query-api')) return new Response(JSON.stringify({ retCode: 0, result: { readOnly, userID: 537264770 } }));
    if (url.includes('/v5/position/list')) return new Response(JSON.stringify({ retCode: 0, result: { nextPageCursor: '', list: [{ symbol: 'ETHUSDT', side: 'Sell', size: '2', avgPrice: '1400', unrealisedPnl: '5' }, { symbol: 'BTCUSDT', side: '', size: '0' }] } }));
    throw new Error('unexpected ' + url);
  };
  try {
    const { config } = await import('../src/config.js');
    config.journalApiKey = 'rk'; config.journalApiSecret = 'rs';
    let res = fakeRes();
    await handleGuardianPositions({ headers: { authorization: 'Bearer ' + jwt({ ...good, repository: 'someone/else' }) } }, res);
    assert.equal(res.status, 401);
    assert.equal(bybitCalls.length, 0);
    res = fakeRes();
    await handleGuardianPositions({ headers: { authorization: 'Bearer ' + jwt(good) } }, res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.positions, [{ symbol: 'ETHUSDT', side: 'short' }]);
    assert.equal(res.body.uid, '537264770');
    assert.ok(!/1400|unrealised|avgPrice|size/.test(JSON.stringify(res.body)));
    assert.ok(bybitCalls.every((c) => c.method === 'GET' && c.key === 'rk' && c.url.startsWith('https://api.bybit.com')));
    readOnly = 0; res = fakeRes();
    await handleGuardianPositions({ headers: { authorization: 'Bearer ' + jwt(good) } }, res);
    assert.equal(res.body.code, 'READ_ONLY_KEY_REQUIRED');
    assert.equal(res.body.positions, undefined);
  } finally { globalThis.fetch = real; }
});
