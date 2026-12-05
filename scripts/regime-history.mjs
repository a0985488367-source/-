#!/usr/bin/env node
/**
 * BTC 大方向（4h 超級趨勢，跟 worker/regime.js 同一套）最近幾天什麼時候翻多／翻空，用來對「翻轉平倉」平掉的單。
 *   DAYS=7 node scripts/regime-history.mjs（demo-report.yml mode=regime）
 */
import { klines } from './research/lib.mjs';
import { atr } from '../src/core/indicators.js';
import { supertrendDir } from '../src/strategies/trend-extra.js';

const DAYS = Math.min(90, Number(process.env.DAYS || 7));
const H4 = 4 * 3_600_000;
const tpe = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
const lines = [];
const log = (s) => { console.log(s); lines.push(s); };

const now = Date.now();
const c = (await klines('BTCUSDT', '4h', 300 + DAYS * 6)).filter((k) => k.time + H4 <= now);
const dir = supertrendDir(c, atr(c, 14), 3);
const from = now - DAYS * 86_400_000;
log(`BTC 4h 超級趨勢（最近 ${DAYS} 天，台灣時間；翻轉時間＝那根 4h 收盤）`);
for (let i = 1; i < c.length; i++) {
  if (c[i].time + H4 < from || dir[i] === dir[i - 1] || dir[i - 1] == null) continue;
  log(`${tpe(c[i].time + H4)} 翻${dir[i] === 1 ? '多' : '空'}（收盤 ${c[i].close}）`);
}
log(`現在：${dir.at(-1) === 1 ? '多' : '空'}（最後一根收在 ${tpe(c.at(-1).time + H4)}，價格 ${c.at(-1).close}）`);

// 翻轉線：跟 supertrendDir 同一套算法，算出最後一根的上下軌；現在是空的話，4h 收盤站上「上軌」才會翻多
{
  const a = atr(c, 14);
  let up = null, dn = null;
  for (let i = 0; i < c.length; i++) {
    if (a[i] == null) continue;
    const mid = (c[i].high + c[i].low) / 2;
    let bu = mid - 3 * a[i], bd = mid + 3 * a[i];
    if (up != null && c[i - 1].close > up) bu = Math.max(bu, up);
    if (dn != null && c[i - 1].close < dn) bd = Math.min(bd, dn);
    up = bu; dn = bd;
  }
  const px = c.at(-1).close, line = dir.at(-1) === 1 ? up : dn;
  log(`翻轉線：${dir.at(-1) === 1 ? '4h 收盤跌破' : '4h 收盤站上'} ${line.toFixed(1)} 才會${dir.at(-1) === 1 ? '翻空' : '翻多'}（距現價 ${(((line - px) / px) * 100).toFixed(1)}%）`);
  const closes = c.map((k) => k.close);
  let g = 0, l = 0;
  for (let i = closes.length - 14; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  log(`4h RSI(14)：${(100 - 100 / (1 + g / (l || 1e-9))).toFixed(0)}；ATR(14)：${a.at(-1).toFixed(0)}（${((a.at(-1) / px) * 100).toFixed(1)}%）`);
  log(`最近 12 根 4h 收盤：${c.slice(-12).map((k) => Math.round(k.close)).join(' → ')}`);
  const day = (n) => c.at(-1 - 6 * n)?.close;
  log(`漲跌：1 天 ${(((px - day(1)) / day(1)) * 100).toFixed(1)}%、3 天 ${(((px - day(3)) / day(3)) * 100).toFixed(1)}%、7 天 ${(((px - day(7)) / day(7)) * 100).toFixed(1)}%`);
  const lo = Math.min(...c.slice(-42).map((k) => k.low)), hi = Math.max(...c.slice(-42).map((k) => k.high));
  log(`7 天區間：低 ${Math.round(lo)}、高 ${Math.round(hi)}；現價離 7 天低點 +${(((px - lo) / lo) * 100).toFixed(1)}%`);
}
if (process.env.GITHUB_ACTIONS) console.log(`::notice title=大方向::${lines.join('%0A')}`);
