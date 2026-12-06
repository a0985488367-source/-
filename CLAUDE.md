# 給 Claude 的工作規則

## 跟使用者溝通

- **一律用繁體中文回答**（包含過程中的進度說明），使用者看不懂英文。
- **回答前儘量先問問題**：需求、背景、偏好不確定時，先用提問（選項式問題）確認清楚再回答或動手，
  讓回答更完整；不要自己猜了就做。
- 使用者的目標：用自動交易把帳戶一直滾上去（之後上真錢約 300U），不想讓賺錢速度變慢；2026-10-01 起 Executor 接 Bybit Demo（正式網模擬資金），6 個 4h／6h 順勢策略自動下單（每單 3%、最多 5 張，唯一回測有穩定優勢的）；
  2026-10-18 起 Demo 另外試跑「1h RSI 回歸」（`RSI_REVERT_*`，signal_id `rsi:`，1R 保本＋追蹤，張數另算最多 3 張，使用者看回測選的；回測 `scripts/research/alt-strategies.mjs` 的 RSI_30_70）；
  2026-10-20 起 Demo 另外試跑「6h HMA 翻轉」（`HMA_FLIP_*`，signal_id `hma:`，Hull MA(55) 轉向＋EMA200 同側，停損 2 ATR、1.5R 後追蹤 1.5R、不移到成本，張數另算最多 3 張；回測 `scripts/research/trend-zoo2.mjs`，3 組 44 檔 12 格全賺 +0.24R；擠進共用 5 張整體反而變差，所以另外算）；
  2026-10-21 起 Demo 另外試跑「唐奇安通道組合」（`DONCHIAN_*`、`worker/donchian.js`、規則共用 `src/strategies/donchian-ensemble.js`，orderLinkId `dc:`，Executor `POST /dc/adjust`）：20 檔大幣只做多、每天 UTC 00:20 調倉，倉位 × 3（使用者選的），持倉數量記在 KV `dc:state`；回測 `scripts/research/wild-zoo.mjs` 的 A（網路上找的論文策略，1 倍年化 +13%、回撤 -11%）；**2026-10-25 使用者停掉**（三天虧約 12U），`DONCHIAN_ENABLED=false` 時 Worker 會把 KV 還記著的持倉平掉、清掉紀錄；
  2026-10-25 起「BTC 大方向」（`worker/regime.js`、`DIRECTION_FILTER=btc-st4h`、`DIRECTION_FLIP_CLOSE=true`，使用者看完回測仍決定上）：BTC 4h 超級趨勢翻多就只開多單、翻空只開空單，套用 6 個順勢＋RSI 回歸＋HMA 翻轉（唐奇安不套用），跟大方向相反的單直接市價平掉（翻轉平倉沒回測過）；方向記在 KV `regime:btc4h`；
  2026-10-26 起 Discord **安靜模式**（`DISCORD_MODE=quiet`，`worker/notify.js`，使用者嫌吵）：一般通知全部不推，只推「兩天報告」（只算 Demo，台灣每隔一天早上 9 點，`REPORT_ANCHOR` 2026-10-27 起）和緊急警報（下單失敗、離強平價不到 3%、兩天內權益掉超過 10%）；新加的 Discord 通知要想清楚是不是緊急（`urgent: true`），GitHub 那邊的 signals／weekly-report 用 `DISCORD_QUIET` 一起靜音；
  SMC 不自動下單，只盯市值前 10 大（`SMC_SYMBOLS`）、15m～1d 七個週期、只推播到 Discord，2026-10-13 起只推 15m／30m／1h（`SMC_PUSH_INTERVALS`，2h 以上只當方向）、上面兩層週期結構同向才推、同幣多週期合併成一則（`SMC_MTF_FILTER`）（SMC 條件組合回測 smc-mix、
  多週期版 mtf-smc 都沒有穩定優勢，真錢一晚連虧）。使用者自己也會手動下單，平倉紀錄裡沒有 signal_id 的就是手動單。

## 改程式與上線

- **改完直接合併**：程式改好、測試（`npm test`）通過、推上功能分支後，自己開 PR 並合併進 `main`，不用再問使用者。
  GitHub 的排程工作流程（訊號掃描、每週報告）只在 `main` 上跑，沒合併就不會生效。
- 合併後如果改到 `worker/`，再手動觸發 `deploy-worker.yml`（ref 用 `main`）讓 Worker 生效。
- `tradingview/smc-plan.pine` 是 `src/smc/` 的 TradingView 逐行改寫版（使用者在 TV 上看 SMC 計畫用）：
  改了 `src/smc/` 的規則要同步改 Pine 版，`tests/tradingview-parity.test.mjs` 會比對兩邊結果。
- `coach/` 是獨立的「SMC 教練」手機 App（掃描板＋圖表教練＋時段），直接 import `src/smc/coach.js`、`src/smc/sessions.js`，
  規則只有一份；`dojo/` 是 SMC 道場學習 App（2026-10-24 整個重做成 2.0：`dojo/js/`，題目全部從 `dojo/mdata` 真實 K 線用 `src/smc/coach.js` 自動出題判題；闖關／排位／劇情三種玩法＋卡牌間隔重考、每日任務、連續天數、圖鑑褪色，存檔在 localStorage `smc-dojo-v2`；網址加 `?debug` 可用 `window.__answer(ok)` 自動作答測流程）。兩個都靠 GitHub Pages（pages.yml）上線。
  2026-10-15 起教練看的幣＝Bybit 成交額前 50（`COACH_TOP`）＋`SMC_SYMBOLS`＋App 搜尋後自己加的（`worker/coach-coins.js`、`/coach-coins`），
  App 掃描板、Discord 教練提醒、教練自動下單共用同一份名單。
  5/5（到位）劇本即時追蹤：App 用 Bybit WebSocket 現價即時更新卡片；Discord 推了「到位」後 Worker 每分鐘用 1 分 K 追蹤
  （`worker/coach-live5.js`，奇數分鐘 `LIGHT_CRON` 只跑這個），到目標／打停損／跑掉／回到進場點／靠近停損都推。
  教練 App 的戰績（`/coach-live`）、盯這單（`/watch`）、交易日誌（`/journal`）後端在 `worker/coach-extras.js`；
  日誌經 Executor 的 `GET /journal` 讀使用者真實帳戶（唯讀金鑰 `BYBIT_READ_API_KEY/SECRET`，用 executor-deploy.yml 同步到 Fly）。
  2026-10-15 起有「教練自動下單」（`worker/coach-auto.js`＋Executor `/coach/*`）：App 開關 關／Demo／真錢（預設關），
  2026-10-20 使用者決定**關掉教練自動下單**（Demo 方案 B 上線後 10 筆全虧 -9.1R，回測重跑同幾天也全虧，不是 bug，是規則沒優勢），教練只當輔助（App＋Discord 提醒）；關掉後還沒成交的教練掛單會自動撤。
  2026-10-17 起用方案 B（`plan: 'B'`，使用者看完回測選的）：只做 1h、停損至少 1.5 ATR、固定 1R 止盈（回測 `scripts/research/coach-improve2*.mjs`：勝率 55%、+0.06～0.08R，15m／30m 怎麼改都虧）；`plan: 'legacy'` 是原本的順 4h＋≥2R／寬鬆 ≥1.5R、每筆風險權益 9%、同時最多 5 筆、當天虧 5 筆停；真錢單走使用者自己的帳戶（COACH_LIVE），跟 6 個順勢策略的主帳戶分開。
  2026-10-15 起「超級趨勢」另外上真錢（`placeTrendLive`／`manageTrendLive`，Executor `/coach/market`、`/coach/set-stop`，orderLinkId `ct:`）：
  Demo 照跑，真錢每單風險 9%、最多 5 張、跟教練共用真錢帳戶，App／coach-auto.yml 可以關（KV `trendlive:cfg`）。
  2026-10-15 起真錢的超級趨勢改成「教練找進場點」（`entry: 'coach'`，沒回測、使用者決定直接上）：翻多／翻空先記成 waiting，
  24 小時內 15m～1h 有同方向教練劇本剛回踩才用教練停損市價進（`fillTrendFromCoach`），保本／追蹤照 4h 的 2 ATR（riskBase）算；Demo 照原本市價進當對照組。
- 2026-12-05 起「真錢副本」（使用者決定：Demo 整套 8 個策略搬到真錢、每單 3%、Demo 照跑當對照組、原本 9% 的真錢超級趨勢併進來）：
  `LIVE_MIRROR_ENABLED=true` 時 `runBreakoutInterval` 每個訊號 Demo 下完，再用 `liveMirrorEnv(env)` 對真錢帳戶下一次（`breakoutOrder` 同一套判斷），
  `run()` 也對真錢跑平倉偵測、追蹤停損、大方向平倉。真錢 env 的 KV 全部加 `live:` 前綴（`worker/live-mirror.js` 的 `prefixedKv`），張數上限、部位紀錄跟 Demo 分開；
  `LIVE_MIRROR_RISK_PCT` 留空＝同 `BREAKOUT_RISK_PCT`。真錢槓桿用 `safeLev`（逐倉，強平在停損外）。
  Executor：請求帶 `X-Executor-Account: live`、簽章內容前面加 `live|`，就整個請求切到 `COACH_LIVE_API_*` 帳戶（`executor/src/account.js`，AsyncLocalStorage）；
  真錢只收策略前綴的 signal_id、冪等記 `live:<id>`、這個幣已經有倉位或掛單（使用者手動單、舊的 ct: 單）就回 `skipped` 不開、取消委託只取消自己前綴的單。
  真錢補單（`liveCatchUp`，`LIVE_CATCHUP_HOURS` 預設 2，使用者要的）：Demo 還開著、開倉 2 小時內、真錢這個幣沒單的，用 Demo 的停損價在真錢補進場；已往有利方向跑 >0.5R 或離停損 <0.5R 不補，每幣每根只試一次（KV `live:catchup:done:*`），真錢沒錢時不記、之後再補；補單結果推一則緊急通知。
  `LIVE_MIRROR_PAUSE_NEW`（2026-12-06 02:12 使用者暫停、11:17 恢復、13:35 使用者決定關掉真錢自動交易改買現貨，現在 true）：true 時真錢不開新單、不補單，已開的照管；**不要用 `LIVE_MIRROR_ENABLED=false` 暫停**，那會讓舊的 9% 真錢超級趨勢恢復。
  打開後 `loadTrendLiveCfg` 一律 `enabled=false`：舊的 9% 真錢超級趨勢不再開新單，已開的 ct: 單照管到平倉。兩天報告、權益警報還是只看 Demo。
- 2026-12-06 起「Guardian 唯讀盯單」（使用者要的，給小白＝ChatGPT 機器人讀）：私有 repo `a0985488367-source/guardian-private` 的 Actions 用 GitHub OIDC（audience `guardian-readonly`）打 Worker `/guardian/positions` → 原樣轉給 Executor `GET /guardian/positions`（`executor/src/guardian.js`）：只認 guardian-private 的 OIDC JWT、只用 `BYBIT_READ_API_*` 唯讀金鑰（先確認 readOnly=1）、只回交易對＋多空＋UID＋查詢時間，沒有任何下單功能。比對結果只寫在私有 repo 的 `results/demo-compare.json`。
- 策略／評分規則的改動要先用 `scripts/research/` 的回測（GitHub Actions `research.yml`）驗證，
  前後半段資料都成立才上線；這個環境連不到交易所，回測只能在 Actions 上跑。
  **策略改動要先把回測數據給使用者看，由使用者決定要不要上線**（只動回測工具的可以直接合併）。
- 回測建議參數：`limit` 5000、`intervals` 30m,1h,4h（跟線上一樣），兩組幣都跑
  （預設 15 檔主流幣，另一組 SUI,TRX,ATOM,FIL,INJ,SEI,TIA,WLD,AAVE,UNI,ETC,BCH,HBAR,ICP,PEPE）。
- **回測一律用 5 分鐘精準版判斷**（`sub=5m`、`sub_days=150`，看「細K區間」分組和 *_5M 變體）。
  原週期算法會把限價單成交那根 K 棒「成交前」的高低點算成獲利，每筆高估約 0.08～0.09R（2026-09-27 發現）；
  2026-09-27 之前的回測結論（保本、追蹤停損、止盈、過濾條件等）都是在高估下選的，要重新驗證。
