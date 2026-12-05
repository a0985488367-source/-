/**
 * 真錢副本（2026-12-05 使用者要的）：Demo 那套策略照跑，同一個訊號另外下到使用者的真錢帳戶。
 *
 * Worker 送請求時帶 X-Executor-Account: live（而且簽章內容會多加 "live|"，換帳戶一定要重簽），
 * 這裡就把整個請求切到真錢帳戶（COACH_LIVE_API_KEY／SECRET，跟真錢超級趨勢／教練用同一組金鑰）。
 * 用 AsyncLocalStorage 帶著帳戶跑，bybit.js 的 bybitCall 沒指定帳戶時就用這裡的。
 *
 * 真錢帳戶同時也是使用者手動下單的帳戶，所以真錢模式有額外保護（routes.js）：
 *   - 只接受策略的 signal_id 前綴（OUR_PREFIXES）
 *   - 這個幣已經有倉位或有掛單（使用者自己的、或舊的真錢超級趨勢 ct: 單）就不開
 *   - 取消委託只取消我們自己的單，不碰使用者的掛單
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

export const runWithAccount = (acct, fn) => store.run(acct, fn);
export const currentAccount = () => store.getStore() ?? null;
export const isLiveMirror = () => currentAccount()?.mirror === true;

/** 策略下單用的 orderLinkId 前綴（worker/index.js 的 SIGNAL_PREFIX）＋ lx（真錢補掛的出場單） */
export const OUR_PREFIXES = ['bo', 'ema', 'macd', 'fo', 'vb', 'st', 'gc', 'rsi', 'hma', 'lx'];
export const isOurLink = (link) => OUR_PREFIXES.some((p) => String(link || '').startsWith(`${p}:`));

/** 簽章內容：真錢請求前面多加 "live|"，Demo 請求跟原本完全一樣 */
export const signPayload = (kind, rawBody) => (kind === 'live' ? 'live|' : '') + rawBody;
