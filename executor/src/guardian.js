/**
 * Guardian 唯讀盯單（2026-12-06 使用者要的：照以前的方式，經 Executor 代查真錢帳戶）。
 *
 * GET /guardian/positions
 *   - 只接受 GitHub Actions 的 OIDC 身分證明（Authorization: Bearer <JWT>），而且一定要是
 *     GUARDIAN_REPO（預設 a0985488367-source/guardian-private）這個私有 repo 的工作流程發的、audience 是 guardian-readonly。
 *     不用另外設通行碼，也不用把下單用的 EXECUTOR_HMAC_SECRET 放進別的 repo。
 *   - 只用真錢帳戶的「唯讀」金鑰（BYBIT_READ_API_KEY／SECRET，教練交易日誌那把）；先跟 Bybit 確認金鑰是唯讀才查。
 *   - 只回傳交易對＋多空、查詢時間、帳戶 UID（給對方比對帳戶符不符）。不回數量、價格、損益、餘額。
 *   - 沒有任何下單、改單、平倉功能。
 */
import { createPublicKey, createVerify } from 'node:crypto';
import { bybitCall, journalAccount } from './bybit.js';

const ISSUER = 'https://token.actions.githubusercontent.com';
export const GUARDIAN_AUDIENCE = 'guardian-readonly';
const guardianRepo = () => (process.env.GUARDIAN_REPO || 'a0985488367-source/guardian-private').trim();

let jwksCache = { at: 0, keys: [] };
async function jwks(fetchImpl) {
  if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  const r = await fetchImpl(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`JWKS ${r.status}`);
  const j = await r.json();
  jwksCache = { at: Date.now(), keys: j.keys || [] };
  return jwksCache.keys;
}
export const _resetJwks = () => { jwksCache = { at: 0, keys: [] }; };

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** 驗 GitHub OIDC JWT（RS256）：簽章、issuer、audience、repository、有效時間。失敗丟錯。 */
export async function verifyGithubOidc(token, { fetchImpl = fetch, now = Date.now() } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('bad-token');
  const [h, p, sig] = parts;
  const header = b64json(h), claims = b64json(p);
  if (header.alg !== 'RS256') throw new Error('bad-alg');
  const jwk = (await jwks(fetchImpl)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown-kid');
  const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('bad-signature');
  if (claims.iss !== ISSUER) throw new Error('bad-issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(GUARDIAN_AUDIENCE)) throw new Error('bad-audience');
  if (claims.repository !== guardianRepo()) throw new Error('bad-repository');
  const t = Math.floor(now / 1000);
  if (!(claims.exp > t) || (claims.nbf && claims.nbf > t + 60)) throw new Error('expired');
  return claims;
}

export async function handleGuardianPositions(req, res, { fetchImpl = fetch } = {}) {
  const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  const auth = String(req.headers.authorization || '');
  try {
    await verifyGithubOidc(auth.replace(/^Bearer\s+/i, ''), { fetchImpl });
  } catch (e) {
    return send(401, { ok: false, code: 'UNAUTHORIZED' });
  }
  const acct = journalAccount();
  if (!acct || !process.env.BYBIT_READ_API_KEY) return send(200, { ok: false, code: 'READ_KEY_NOT_SET' });
  try {
    const k = await bybitCall('GET', '/v5/user/query-api', {}, { retries: 1, acct });
    if (k?.readOnly !== 1) {
      // 診斷用：哪些權限有開、金鑰備註（不回傳金鑰本身）
      const perms = Object.entries(k?.permissions || {}).filter(([, v]) => Array.isArray(v) && v.length).map(([g, v]) => `${g}:${v.join('/')}`);
      return send(200, { ok: false, code: 'READ_ONLY_KEY_REQUIRED', detail: { readOnly: k?.readOnly ?? null, note: k?.note ?? '', permissions: perms, uid: String(k?.userID ?? '') } });
    }
    const checkedAt = Date.now();
    const seen = new Map();
    let cursor = '';
    for (let n = 0; n < 30; n++) {
      const page = await bybitCall('GET', '/v5/position/list', { category: 'linear', settleCoin: 'USDT', limit: 200, ...(cursor ? { cursor } : {}) }, { retries: 1, acct });
      if (!Array.isArray(page?.list)) return send(200, { ok: false, code: 'INVALID_POSITION_PAGE' });
      for (const row of page.list) {
        if (!(Number(row.size) > 0)) continue;
        if (!['Buy', 'Sell'].includes(row.side)) continue;
        const side = row.side === 'Buy' ? 'long' : 'short';
        seen.set(`${row.symbol}:${side}`, { symbol: row.symbol, side });
      }
      cursor = page.nextPageCursor || '';
      if (!cursor) return send(200, { ok: true, account: 'live', uid: String(k.userID ?? ''), checkedAt, positions: [...seen.values()] });
    }
    return send(200, { ok: false, code: 'INCOMPLETE_POSITION_PAGINATION' });
  } catch (e) {
    const m = /\[(\d+)\]/.exec(e.message || '');
    return send(200, { ok: false, code: m ? `BYBIT_API_${m[1]}` : 'BYBIT_READ_FAILED' });
  }
}
