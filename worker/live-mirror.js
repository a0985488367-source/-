/**
 * 真錢副本的小工具（worker/index.js 的 liveMirrorEnv 用）。
 *
 * prefixedKv：把 KV 包一層，所有 key 自動加前綴（真錢用 live:），list 回來的 name 再把前綴拿掉，
 * 所以 trackedPositions、張數上限、追蹤停損這些程式不用改，Demo 和真錢的紀錄自然分開。
 * 同一個 KV＋前綴永遠回同一個物件（index.js 的 recentWrites 是照 KV 物件記剛寫入的部位）。
 */
const cache = new WeakMap();
export function prefixedKv(kv, prefix) {
  if (!kv) return kv;
  if (!cache.has(kv)) cache.set(kv, new Map());
  const byPrefix = cache.get(kv);
  if (byPrefix.has(prefix)) return byPrefix.get(prefix);
  const wrapped = {
    get: (k, o) => kv.get(prefix + k, o),
    put: (k, v, o) => kv.put(prefix + k, v, o),
    delete: (k) => kv.delete(prefix + k),
    list: async (o = {}) => {
      const r = await kv.list({ ...o, prefix: prefix + (o.prefix ?? '') });
      return { ...r, keys: r.keys.map((x) => ({ ...x, name: x.name.slice(prefix.length) })) };
    },
  };
  byPrefix.set(prefix, wrapped);
  return wrapped;
}

/**
 * 大方向平倉的通知（真錢版）：大方向翻轉的說明 Demo 那則已經推過，真錢只在真的有平倉／平不掉時推，標題加「💰真錢」。
 */
export const livePost = (postDiscord) => async (env, payload) => {
  const desc = (payload.embeds || []).map((x) => x.description || '').join('\n');
  if (!/平掉反方向|沒平成/.test(desc)) return null;
  return postDiscord(env, { ...payload, embeds: payload.embeds.map((x) => ({ ...x, title: `💰真錢｜${x.title}` })) });
};
