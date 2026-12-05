import { logger } from './logger.js';
import { handleCoachOrder, handleCoachCancel, handleCoachState, handleCoachLeverage, handleCoachMarket, handleCoachSetStop, handleCoachUniverse } from './coach.js';
import { verifyRequest } from './hmac.js';
import { handleDcAdjust } from './donchian.js';
import { coachAccount } from './coach.js';
import { runWithAccount, signPayload } from './account.js';
import { handleGuardianPositions } from './guardian.js';
import {
  handleTrade, handleAddExitLeg, handleSetStop, handleCancelAll, handleClose,
  handlePosition, handleBalance, handleAccountInfo, handleInstrument, handleHealth, handleEmergencyStop, handleHistory, handleJournal, handleLedger,
} from './routes.js';

const MAX_BODY_BYTES = 64 * 1024; // 交易指令的 payload 很小，64KB 綽綽有餘，順便擋掉異常大的請求

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('request body 太大'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 需要 HMAC 驗證的路由（所有會查帳戶資訊或下單／改單的端點）；/health 刻意
// 不需要驗證，給存活監控用，本身不會洩漏任何敏感資訊。
const AUTHENTICATED_ROUTES = new Map([
  ['POST /trade', (req, res, body) => handleTrade(req, res, body)],
  ['POST /add-exit-leg', (req, res, body) => handleAddExitLeg(req, res, body)],
  ['POST /set-stop', (req, res, body) => handleSetStop(req, res, body)],
  ['POST /cancel-all', (req, res, body) => handleCancelAll(req, res, body)],
  ['POST /close', (req, res, body) => handleClose(req, res, body)],
  ['POST /emergency-stop', (req, res, body) => handleEmergencyStop(req, res, body)],
  ['POST /coach/order', (req, res, body) => handleCoachOrder(req, res, body)],
  ['POST /coach/cancel', (req, res, body) => handleCoachCancel(req, res, body)],
  ['POST /coach/leverage', (req, res, body) => handleCoachLeverage(req, res, body)],
  ['POST /coach/market', (req, res, body) => handleCoachMarket(req, res, body)],
  ['POST /coach/set-stop', (req, res, body) => handleCoachSetStop(req, res, body)],
  ['POST /dc/adjust', (req, res, body) => handleDcAdjust(req, res, body)],
]);

/** GET 系列的驗證端點沒有 body，簽章用空字串當 payload；驗證失敗一律回 401，不透露細節（避免幫攻擊者除錯簽章） */
async function checkAuth(req, res, rawBody) {
  const result = verifyRequest(req.headers['x-executor-timestamp'], req.headers['x-executor-signature'], signPayload(accountKind(req), rawBody));
  if (!result.ok) {
    logger.warn('請求驗證失敗', { path: req.url, reason: result.reason, ip: req.socket?.remoteAddress });
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '未授權' }));
    return false;
  }
  return true;
}

const accountKind = (req) => (req.headers['x-executor-account'] ? String(req.headers['x-executor-account']).trim().toLowerCase() : '');

/** 真錢副本（X-Executor-Account: live）可以用的端點；緊急停止、教練、唐奇安這些各有自己的帳戶規則，不開放 */
const LIVE_ROUTES = new Set([
  'POST /trade', 'POST /add-exit-leg', 'POST /set-stop', 'POST /cancel-all', 'POST /close',
  'GET /position', 'GET /balance', 'GET /account-info', 'GET /instrument', 'GET /history', 'GET /ledger',
]);

async function router(req, res) {
  const kind = accountKind(req);
  if (!kind) return routeRequest(req, res);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname}`;
  const deny = (status, error) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
  if (kind !== 'live') return deny(400, `不認得的帳戶 ${kind}`);
  if (!LIVE_ROUTES.has(key)) return deny(400, `真錢副本不能用 ${key}`);
  const acct = coachAccount('live');
  if (!acct) return deny(400, '真錢帳戶沒有設定金鑰（COACH_LIVE_API_KEY／SECRET）');
  // 持倉在 Demo 是公開查詢，真錢一律要驗證
  if (key === 'GET /position' && !(await checkAuth(req, res, ''))) return;
  return runWithAccount({ ...acct, mirror: true }, () => routeRequest(req, res));
}

async function routeRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname}`;

  if (key === 'GET /health') return handleHealth(req, res);
  if (key === 'GET /position') return handlePosition(req, res, Object.fromEntries(url.searchParams));
  if (key === 'GET /balance') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleBalance(req, res);
  }
  if (key === 'GET /account-info') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleAccountInfo(req, res);
  }
  if (key === 'GET /history') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleHistory(req, res, Object.fromEntries(url.searchParams));
  }
  if (key === 'GET /ledger') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleLedger(req, res, Object.fromEntries(url.searchParams));
  }
  // Guardian 唯讀盯單：只認 guardian-private 的 GitHub OIDC 身分，只查真錢唯讀金鑰的持倉方向（guardian.js）
  if (key === 'GET /guardian/positions') return handleGuardianPositions(req, res);
  if (key === 'GET /journal') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleJournal(req, res, Object.fromEntries(url.searchParams));
  }
  if (key === 'GET /coach/universe') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleCoachUniverse(req, res);
  }
  if (key === 'GET /coach/state') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleCoachState(req, res, Object.fromEntries(url.searchParams));
  }
  if (key === 'GET /instrument') {
    if (!(await checkAuth(req, res, ''))) return;
    return handleInstrument(req, res, Object.fromEntries(url.searchParams));
  }

  const handler = AUTHENTICATED_ROUTES.get(key);
  if (handler) {
    const rawBody = await readBody(req).catch((e) => { res.writeHead(e.status || 400).end(e.message); return null; });
    if (rawBody === null) return;
    if (!(await checkAuth(req, res, rawBody))) return;
    let body;
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'body 不是合法的 JSON' }));
      return;
    }
    return handler(req, res, body);
  }

  res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
}

/** 給 node:http 的 createServer() 用，也給測試直接呼叫（不需要真的綁 port） */
export function createRequestHandler() {
  return (req, res) => {
    router(req, res).catch((e) => {
      logger.error('未預期的例外', { path: req.url, error: e.message, stack: e.stack });
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    });
  };
}
