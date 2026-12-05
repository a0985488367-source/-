/**
 * SMC 即時進場守門員（Cloudflare Worker）
 *
 * 分工（預設）：
 *   GitHub Actions  每小時做全市場 SMC 分析 → data/market.json（重運算）
 *   這支 Worker      每 2 分鐘比對現價與已算好的進場區 → 價格一到就推 Discord（輕運算）
 *
 * 為什麼原本這樣切：Workers 免費方案的 CPU 時間極短，跑不動完整的結構分析；
 * 但「比對價格」只是讀 JSON 加一個迴圈，幾毫秒就結束，非常適合高頻執行。
 * 升級到 Workers Paid（CPU 時間上限拉到 30 秒）之後，可以選擇性讓 Worker
 * 自己做縮小範圍的即時掃描，見下方「Worker 自己掃描」。
 *
 * 需要的設定：
 *   Secret    DISCORD_WEBHOOK_URL   Discord webhook 網址
 *   Variable  MARKET_URL            market.json 的網址（預設指向本倉庫）
 *   Variable  MIN_SCORE             只盯幾分以上的計畫（預設 65）
 *   KV        SMC_KV                用來記住已經通知過的標的，避免重複洗頻
 *
 * ── Worker 自己掃描（選用，預設關閉，需要 Workers Paid）───────────────
 * 開啟後不再讀 data/market.json，改成 Worker 自己即時分析市場，把「新機會
 * 多久出現一次」從 GitHub 排程實際上的 2～4 小時一次拉到每一批幾分鐘的
 * 等級。這份即時掃描只給這支 Worker 自己用，**不會**寫回 data/market.json，
 * App 網站的全市場掃描頁面看到的還是 GitHub 那份（120 檔、含資金費率），
 * 兩邊互不取代。
 *
 * 採「分批」架構，不是一次掃完整個候選池：實測 SMC 結構分析本身很便宜
 * （120 檔全掃只要不到 1 秒 CPU 時間，30 秒上限完全夠用），真正的瓶頸是
 * 對外請求——Cloudflare Worker 打外部 API 是從邊緣節點的共用 IP 出去，
 * 跟同時間其他 Cloudflare 客戶共用同一個 IP，一次塞太多請求容易被交易所
 * 的 IP 限流擋掉（實測一次掃 20 檔就有 3 成起跳的失敗率）。分批把請求量
 * 攤開在時間軸上，同一批內也用 WORKER_SCAN_CONCURRENCY 限制同時發出的
 * 請求數，兩者都是在跟「這個 IP 看起來太像機器人」拉開距離，不是在省
 * CPU。每次真的重新掃描只處理 WORKER_SCAN_BATCH_SIZE 檔（候選池裡的一
 * 小段，循環索引），每隔 WORKER_SCAN_BATCH_INTERVAL_MIN 分鐘才算下一批，
 * 結果累積進 SMC_KV，繞完一輪候選池（≈ TOP / BATCH_SIZE 批）就等於整個
 * 候選池都更新過一次。例如 TOP=120、BATCH_SIZE=20、INTERVAL=10 分鐘 →
 * 6 批 × 10 分鐘 ≈ 1 小時涵蓋 120 檔；縮小 BATCH_SIZE 或 CONCURRENCY 可以
 * 再降低單批的請求密度。
 *
 * 候選池一批就裝得下（例如 SMC_SYMBOLS 只盯 10 檔、BATCH_SIZE=20）時，
 * 改成「那個週期有新的 K 棒收盤才重掃」（收盤後約 1～3 分鐘）：分析只看
 * 已收盤的 K 棒，沒有新收盤的 K 棒重掃結果也一樣；這樣 15m 每 15 分鐘、
 * 1d 每天更新一次，計畫跟 App 圖表（同樣只看已收盤 K 棒）對得上。另外
 * 超過 2 小時沒掃、或上一批有抓資料失敗的，也會照 BATCH_INTERVAL_MIN 補掃。
 *
 * 「算下一批」跟「Worker 每 2 分鐘的 cron 頻率」是兩回事：比對現價、自動
 * 下單這些仍然每 2 分鐘執行，只有「輪到的那一批要不要重新分析」照
 * WORKER_SCAN_BATCH_INTERVAL_MIN 的頻率跑，沒輪到批次的 tick 只讀 KV
 * 累積的結果，幾乎不用額外的請求或 CPU。
 *
 * 累積門檻（WORKER_SCAN_MIN_SCORE）刻意跟推播／下單門檻（MIN_SCORE）分開，
 * 不能搞混：掃描階段只要「這是個有效計畫」就先存起來（跟 GitHub Actions
 * 那份 data/market.json 的做法一致），要不要因此推播、下單留到 run() 檢查
 * 現價那一步才照 MIN_SCORE 篩。如果掃描這一步就直接套用 MIN_SCORE，等於
 * 「這一批剛好有幾檔當下超過門檻」才留得下來，候選池繞完一輪也累積不了
 * 多少標的——這是實測踩到的坑，記錄下來避免以後又改回去。
 *
 *   Variable  WORKER_SCAN_ENABLED             'true' 才會啟用（預設關閉）
 *   Variable  WORKER_SCAN_TOP                 候選池總大小（預設 120，依成交額
 *             排序取前 N 檔，循環一輪會全部掃過一次）
 *   Variable  WORKER_SCAN_BATCH_SIZE          每批真的重新掃描幾檔（預設 20；
 *             愈大單批 CPU 愈吃緊，愈小一輪要花愈久才能涵蓋整個候選池）
 *   Variable  WORKER_SCAN_BATCH_INTERVAL_MIN  幾分鐘算下一批（預設 10）
 *   Variable  WORKER_SCAN_INTERVAL            進場週期，可以逗號分隔開多個
 *             （例如 "3m,15m,30m,1h"，預設 1h，跟 GitHub 那份一致）：每個
 *             週期各自輪流掃描，同一個 tick 只會真的重新掃描一個到期的
 *             週期，不會因為多加週期就讓單批的請求量變大——細節見
 *             getFreshMarket() 的說明
 *   Variable  WORKER_SCAN_MIN_SCORE           掃描累積門檻（預設 0，幾乎不濾）
 *   Variable  WORKER_SCAN_CONCURRENCY         單批內同時發出的請求數（預設 3；
 *             Cloudflare 邊緣節點是共用 IP，愈大愈容易被交易所限流擋掉）
 *
 * 注意：即使有分批，長期下來對外部交易所 API 的請求量還是會比原本 GitHub
 * 排程高（頻率拉高了），開啟前請留意交易所的速率限制。
 *
 * ── 自動下單（選用，預設關閉）──────────────────────────────────────────
 * 價格到了進場區時，除了推播 Discord，也可以順手在 Bybit **模擬交易（Demo）**
 * 帳戶自動送出一張市價單（一定帶停損／停利，數量由帳戶餘額 × 風險 % 算出）。
 * 刻意只接 Demo（假錢）：這是為了先驗證整條自動下單的管線本身有沒有問題，
 * 不是為了真的用真錢自動交易 —— 之後真的要接真錢，需要另外、更謹慎地評估。
 *
 * ⚠️ Worker 自己不會直接呼叫 Bybit 私有 API：Bybit 對美國地區的 IP 有整體
 * 封鎖（CloudFront 回「configured to block access from your country」），
 * Cloudflare Worker 的共用出口 IP 偶爾會被分配到判定成美國的節點，一旦
 * 分配到，查餘額／下單這些私有 API 呼叫就會全部失敗。改成透過一個獨立
 * 部署的服務（見 executor/ 資料夾、它自己的 README）：
 *
 *   Worker（掃描訊號、判斷策略、算好倉位大小跟出場階梯、Discord 通知）
 *     │  HTTPS + HMAC-SHA256 簽章
 *     ▼
 *   Bybit Executor（部署在固定 IP、非美國地區的 VPS，Bybit API Key 只放
 *   這裡）── Worker 完全拿不到、也不需要 Bybit 的金鑰
 *     │
 *     ▼
 *   Bybit Demo Trading API
 *
 * 策略判斷（進場時機、風險計算、槓桿、分批出場階梯怎麼分）全部留在
 * Worker，沿用 src/smc/manage.js 那套規則，這部分完全沒變；Executor
 * 只負責「照著執行」，不做任何策略判斷。
 *
 *   Secret    EXECUTOR_URL            Executor 服務的網址（例如
 *             https://executor.你的網域.com，前面要有 HTTPS，見 executor/README.md）
 *   Secret    EXECUTOR_HMAC_SECRET    跟 Executor 的 .env 要完全一樣的隨機字串
 *   Secret    AUTO_TRADE_TOKEN        自己取一串亂碼，用來保護下面的開關網址
 *   Variable  AUTO_TRADE_RISK_PCT    每筆風險占帳戶餘額的 %（預設 1，固定值，不分評分高低）
 *   Variable  AUTO_TRADE_LEVERAGE_MIN/MAX  槓桿倍數的範圍（預設 3～10），照訊號評分線性插值，
 *             評分等於 MIN_SCORE 給 MIN 倍、100 分給 MAX 倍，會自動不超過該合約上限。
 *             槓桿只影響「用多少保證金」，不影響「這筆最多虧多少錢」（停損永遠先決定風險
 *             金額），所以照評分調槓桿不會有「分數愈高賭愈大」的問題——這跟照評分調
 *             倉位大小是兩回事，倉位大小目前刻意維持固定 %，不分評分。
 *   Variable  AUTO_TRADE_MAX_MARGIN_PCT  單筆最多佔用帳戶可用餘額的 %（預設 25）。
 *             停損距離很近時，光靠 AUTO_TRADE_RISK_PCT 算出來的數量可能需要用掉
 *             幾乎全部的保證金，變成一張單就把其他訊號的下單空間吃光；超過這個
 *             上限會先試著拉高槓桿省保證金，還是不夠才縮小數量（縮小數量代表
 *             這筆萬一真的停損出場，實際虧損會比 AUTO_TRADE_RISK_PCT 設定的更小，
 *             方向保守，不會讓風險變大）。
 *   Variable  AUTO_TRADE_DIRECTIONS  允許自動下單的方向，逗號分隔（預設 long）。
 *             不在清單裡的方向照樣推播 Discord、照樣進模擬盤紀錄，只是不下單，
 *             資料會繼續累積，之後可以用數據決定要不要重新打開。
 *   Variable  AUTO_TRADE_EXCLUDE_POI  不自動下單的進場區類型，逗號分隔（預設 Order Block，
 *             模擬盤紀錄裡唯一期望值為負的類型）。行為跟上面一樣：照樣推播、只是不下單；
 *             設成空字串就全部類型都下。
 *   Variable  AUTO_TRADE_MAX_OPEN_RISK_PCT  所有追蹤中部位「停損打到還會虧多少」加總的上限，
 *             占帳戶餘額的 %（預設 6，0＝不限制）。幣圈同漲同跌，同時開一堆同方向
 *             的單等於同一個賭注；已經搬到成本價的部位不佔額度。超過一樣只通知不下單。
 *   Variable  AUTO_TRADE_MIN_STOP_PCT  停損距離（占進場價 %）低於這個值就不自動下單（預設 1，0＝不限制）。
 *             手續費是按倉位價值收的，停損愈近、同樣風險金額的倉位愈大，
 *             一進一出的吃單手續費（約 0.11%）在 0.5% 停損時就吃掉 0.22R。
 *   Variable  AUTO_TRADE_MIN_SIZE_PCT  倉位最少要有「用帳戶總額算出來該有的大小」的這個 %（預設 50，0＝不限制）。
 *             可用保證金被其他部位佔掉、或保證金上限縮量之後小於這個比例，就只通知不下單。
 *   Variable  AUTO_TRADE_MIN_TP1_RR  第一個止盈目標至少要幾 R 才下單（預設 1.5，0＝不限制）。
 *             回測兩組各 15 幣、前後半段四格都比全部都做好，最大回撤也小很多。
 *   Variable  AUTO_TRADE_BTC_TREND_EMA  BTC 同週期最後一根已收盤 K 棒在這條 EMA 之上（漲勢）就不下空單（預設 200，0＝不限制）。
 *             讀不到 BTC 走勢時也不下空單。回測：EMA200 四格都贏；EMA50 不成立，所以只用長期趨勢。
 *   KV        SMC_KV 的 auto-trade:enabled 這個 key，預設不存在＝關閉
 *
 * 下單成功後會把這筆部位記進 SMC_KV（key 開頭 open-pos:），之後每次執行都
 * 會比對「追蹤中的部位」跟 Bybit（透過 Executor）現在實際的持倉，少了的
 * 就代表平倉了，推一則結算通知（用偵測到平倉當下的市價估算 R，不是交易所
 * 的精確成交價）。
 *
 * ── 部位管理（保本鏢／移到成本價／追蹤停損）─────────────────────────────
 * 下單套用的是 README「部位管理」那段 A/B 實測驗證過的同一組規則
 * （src/smc/manage.js 的 DEFAULT_MANAGEMENT／buildLadder，跟模擬盤追蹤、
 * 回測共用同一份常數，三條規則綁在一起才有實測的 75% 勝率）：
 *   1. 保本鏢：開倉當下就把 +0.5R 的分批出場單（34% 部位）掛成真的 Bybit
 *      reduce-only 限價單，剩餘部位平均分給原本的目標價，也都掛成限價單——
 *      價格到了交易所自己成交，不用等 Worker 輪詢才發現。
 *   2. 移到成本價：獲利到 +0.5R 之後，把停損搬到進場價 +0.05R（多單，空單反向）。
 *   3. 追蹤停損：獲利超過 +1R 之後，停損改成跟著最高獲利走，距離 0.5R，
 *      只會愈移愈緊，不會反向鬆開。
 * 這兩條停損規則靠 Worker 每 2 分鐘輪詢現價、算目前的 maxFavorableR 有沒有
 * 過門檻，過了就透過 Executor 把停損單搬過去（分批出場單是開倉當下就掛好
 * 的真實限價單，不需要輪詢）。
 *
 * 開關（開啟後才會真的下單，就算 Executor 設定好了）：
 *   GET /auto-trade/status         查看目前開/關（不需要 token，唯讀）
 *   GET /auto-trade/on?token=xxx   開啟
 *   GET /auto-trade/off?token=xxx  關閉 —— 這個網址建議加到手機主畫面當緊急煞車
 * 這是 Worker 這邊的開關（KV 裡的旗標，控制「要不要送單過去」）；Executor
 * 自己也有一層獨立的緊急停止（見 executor/README.md），兩層互相獨立，
 * 任何一層擋下來都不會下單。
 *
 * 部署走的是 esbuild 打包（見 deploy-worker.yml），把這個檔案跟它 import
 * 的 SMC 引擎（src/market/scan.js 及其依賴）打包成一個檔案再上傳，所以這裡
 * 可以正常 import。
 *
 * ── 把 Worker 自己的掃描結果寫回 data/market.json（選用，預設關閉）────────
 * 開了 WORKER_SCAN_ENABLED 之後，Worker 自己算的那份預設只給自己用，
 * App 網站「全市場掃描」頁面看到的還是 GitHub Actions 那份（會被 GitHub
 * 免費版的排程節流，常常 2～4 小時才更新一次）。設定這個 secret 之後，
 * Worker 每算完一批（約每 WORKER_SCAN_BATCH_INTERVAL_MIN 分鐘一次）就會
 * 順便透過 GitHub Contents API 把累積的結果寫回 data/market.json，
 * App 頁面也會跟著即時更新，不用再等 GitHub 的排程。
 *
 * 資金費率／未平倉量（GitHub 那份才有算）不會因此消失：寫回前會先讀舊檔，
 * 把舊資料裡每個標的的 `deriv` 欄位原封不動接到新資料同一個標的上，沒有
 * 對到的（Worker 這批新掃到、舊檔沒有的標的）就沒有這欄，UI 會顯示「—」。
 *
 *   Secret    GITHUB_API_TOKEN   GitHub fine-grained PAT，只需要這個倉庫的
 *             Contents 讀寫權限（Settings → Developer settings →
 *             Fine-grained tokens），絕對不要給超出這個倉庫的權限
 *   Variable  GITHUB_REPO        預設 a0985488367-source/-
 *   Variable  GITHUB_MARKET_PATH 預設 data/market.json
 *
 * 沒設定 GITHUB_API_TOKEN 就完全不會嘗試寫入，行為跟現在一樣。
 */

import { scanMarket } from '../src/market/scan.js';
import { DEFAULT_MANAGEMENT, buildLadder } from '../src/smc/manage.js';
import { PROVIDERS } from '../src/data/providers.js';
import { intervalToMs } from '../src/core/utils.js';
import { sizePosition } from '../src/prop/rules.js';
import { ema } from '../src/core/indicators.js';
import { breakoutSignal } from '../src/strategies/breakout.js';
import { emaCrossSignal } from '../src/strategies/ema-cross.js';
import { macdZeroSignal } from '../src/strategies/macd-zero.js';
import { fakeoutSignal, FAKEOUT_DEFAULTS } from '../src/strategies/fakeout.js';
import { handleAiAsk, aiStatus, aiSetBudget } from './ai.js';
import { UPPER_TFS, GATE_BARS, structureOf, mtfGate } from '../src/smc/mtf-gate.js';
import { trendExtraSignal, trendExtraIndicators, TREND_EXTRA_STOP_ATR } from '../src/strategies/trend-extra.js';
import { analyze as coachAnalyze, structure as coachStructure, atrOf as coachAtr, coachState, coachFollow } from '../src/smc/coach.js';
import { runCoachAuto, handleCoachAuto, autoCandidate, placeTrendLive, manageTrendLive, fillTrendFromCoach, trendWaitingSyms, safeLev } from './coach-auto.js';
import { sessionOf } from '../src/smc/sessions.js';
import { coachCoins, handleCoachCoins } from './coach-coins.js';
import { addReady, checkReady } from './coach-live5.js';
import { gate as notifyGate, runDigest } from './notify.js';
import { runDonchian, donchianHeld, handleDonchianStatus } from './donchian.js';
import { btcRegime, regimeAllows, enforceRegime, REGIME_KEY } from './regime.js';
import { prefixedKv, livePost } from './live-mirror.js';
import { appTokenOk, loadCoachLive, saveCoachLive, trackCoachLive, coachLiveResponse, handleWatch, checkWatches, journalResponse, maybeDailyReport } from './coach-extras.js';

const DEFAULTS = {
  MARKET_URL: 'https://raw.githubusercontent.com/a0985488367-source/-/main/data/market.json',
  MIN_SCORE: '65',
  MAX_MARKET_AGE_MIN: '240',
  ALERT_TTL_SEC: '21600', // 同一個進場區 6 小時內只通知一次
  NEAR_PCT: '0.08',       // 距離進場區多近就算「到了」（%）
  AUTO_TRADE_RISK_PCT: '1',
  AUTO_TRADE_LEVERAGE_MIN: '3',
  AUTO_TRADE_LEVERAGE_MAX: '10',
  AUTO_TRADE_MAX_MARGIN_PCT: '25',
  AUTO_TRADE_DIRECTIONS: 'long',
  AUTO_TRADE_EXCLUDE_POI: 'Order Block',
  AUTO_TRADE_MAX_OPEN_RISK_PCT: '6',
  AUTO_TRADE_MIN_STOP_PCT: '1',
  AUTO_TRADE_MIN_SIZE_PCT: '50',
  AUTO_TRADE_MIN_TP1_RR: '1.5',
  AUTO_TRADE_BTC_TREND_EMA: '200',
  WORKER_SCAN_ENABLED: 'false',
  // SMC 只盯這些幣（逗號分隔，例如市值前 10 大）；留空＝照成交額排的 WORKER_SCAN_TOP 檔。
  // 有設的話 Worker 掃描只抓這些，推播／下單也只看這些
  SMC_SYMBOLS: '',
  WORKER_SCAN_TOP: '120',              // 候選池總大小：想涵蓋幾檔（循環一輪會全部算過）
  WORKER_SCAN_BATCH_SIZE: '20',        // 每次真的重新掃描只算這麼多檔，請求量才不會一次太密集
  WORKER_SCAN_BATCH_INTERVAL_MIN: '10', // 幾分鐘算下一批；一輪時間 ≈ (TOP/BATCH_SIZE) × 這個值
  WORKER_SCAN_INTERVAL: '1h',
  WORKER_SCAN_MIN_SCORE: '0', // 掃描時累積用的門檻，故意很低；真正要不要推播/下單看 MIN_SCORE
  WORKER_SCAN_CONCURRENCY: '3', // 單批內同時發出的請求數，共用 IP 愈大愈容易被限流
  GITHUB_REPO: 'a0985488367-source/-',
  GITHUB_MARKET_PATH: 'data/market.json',
  // 4 小時突破策略（見 src/strategies/breakout.js、runBreakout()）；預設關閉
  BREAKOUT_ENABLED: 'false',
  BREAKOUT_INTERVAL: '4h',
  BREAKOUT_INTERVALS: '',        // 逗號分隔的多個週期（例如 4h,6h）；留空＝只用 BREAKOUT_INTERVAL
  // 順勢策略「只推播、不下單」：'true' 時訊號推到 Discord 給人手動下單，完全不碰 Executor
  ALT_SIGNAL_ONLY: 'false',
  // 自營商考試帳戶（手動下單用）：有設帳戶大小，推播會多一欄「考試帳戶建議數量」
  PROP_ACCOUNT_SIZE: '',
  PROP_RISK_PCT: '0.5',
  PROP_MAX_LEVERAGE: '5',
  PROP_FEE_PCT: '0.06',
  BREAKOUT_SYMBOLS: '',          // 留空＝BREAKOUT_DEFAULT_SYMBOLS（回測驗證過的 74 檔）
  BREAKOUT_RISK_PCT: '3',        // 每單冒帳戶總額的 %
  BREAKOUT_MAX_OPEN: '5',        // 突破單＋EMA 交叉單加起來最多同時幾張
  BREAKOUT_MAX_SAME_DIR: '3',    // 其中同方向（都做多或都做空）最多幾張；幣價常一起漲跌，虧損會疊在一起
  BREAKOUT_LOOKBACK: '55',
  BREAKOUT_STOP_ATR: '2',
  BREAKOUT_TP_R: '1',            // 固定止盈 R，全部一次出場，不保本不追蹤
  BREAKOUT_LEVERAGE: '5',
  // 真錢副本（2026-12-05）：8 個策略同一個訊號另外下到真錢帳戶（Executor 的 COACH_LIVE 金鑰），Demo 照跑
  LIVE_MIRROR_ENABLED: 'false',
  LIVE_MIRROR_RISK_PCT: '', // 留空＝跟 Demo 一樣用 BREAKOUT_RISK_PCT
  LIVE_CATCHUP_HOURS: '2', // 補單：Demo 開了、真錢沒開到的單，開倉後幾小時內還能補（0＝不補）
  BREAKOUT_DIRECTIONS: 'long,short',
  BREAKOUT_MAX_DELAY_MIN: '30',  // K 棒收盤超過這麼久才看到就不進場（進場價跟回測差太多）
  BREAKOUT_BATCH_SIZE: '15',     // 每次 tick（2 分鐘）最多判斷幾檔，避免被交易所限流
  BREAKOUT_CONCURRENCY: '2',     // 同時發出的 K 棒請求數
  BREAKOUT_MAX_TRIES: '6',       // 同一根 K 棒每個幣最多試幾次（被限流就下一次 tick 再試）
  // K 棒資料源順序：Cloudflare 的共用 IP 打 Bybit／Binance 常被限流（HTTP 429），OKX 比較穩
  BREAKOUT_PROVIDERS: 'okx,bybit-linear,bybit,binance',
  // 4 小時 EMA20／50 均線交叉（見 src/strategies/ema-cross.js）；跟突破單共用清單、K 棒、
  // 每單風險（BREAKOUT_RISK_PCT）和張數上限（BREAKOUT_MAX_OPEN／BREAKOUT_MAX_SAME_DIR）；預設關閉
  EMA_CROSS_ENABLED: 'false',
  EMA_CROSS_FAST: '20',
  EMA_CROSS_SLOW: '50',
  EMA_CROSS_STOP_ATR: '2',
  EMA_CROSS_BE_R: '1',           // 賺到幾 R 停損移到成本（EMA 交叉、MACD 零軸共用）
  EMA_CROSS_TRAIL_FROM_R: '1.5', // 賺到幾 R 開始追蹤停損（同上）
  EMA_CROSS_TRAIL_GAP_R: '1.5',  // 追蹤停損跟最高獲利的距離（R）（同上）
  // MACD 穿零軸（見 src/strategies/macd-zero.js）；出場跟 EMA 交叉一樣（保本＋追蹤）；預設關閉
  MACD_ZERO_ENABLED: 'false',
  MACD_ZERO_STOP_ATR: '2',
  // 假突破反手（見 src/strategies/fakeout.js）：結構高低點被突破後沒延續、出現 MSS 就反手；
  // 停損在假突破極值外 0.1 ATR、止盈固定 BREAKOUT_TP_R；預設關閉
  FAKEOUT_ENABLED: 'false',
  // 放量突破／超級趨勢／黃金交叉（見 src/strategies/trend-extra.js）；跟上面的策略共用清單、每單風險和張數上限。
  // 放量突破固定止盈 VOL_BREAK_TP_R；超級趨勢、黃金交叉跟 EMA 交叉一樣保本＋追蹤、不設止盈；預設關閉
  VOL_BREAK_ENABLED: 'false',
  VOL_BREAK_TP_R: '2',
  SUPERTREND_ENABLED: 'false',
  GOLDEN_CROSS_ENABLED: 'false',
  // RSI 回歸（2026-10-18 使用者選上 Demo 試跑，見 src/strategies/trend-extra.js）：保本＋追蹤、不設止盈；
  // 張數另外算（RSI_REVERT_MAX_OPEN），不佔上面 6 個順勢策略的 BREAKOUT_MAX_OPEN；預設關閉
  RSI_REVERT_ENABLED: 'false',
  RSI_REVERT_MAX_OPEN: '3',
  // HMA 翻轉（2026-10-20 使用者選上 Demo 試跑，見 src/strategies/trend-extra.js）：不設止盈、不移到成本，
  // 賺 HMA_FLIP_TRAIL_FROM_R 之後追蹤（距離 HMA_FLIP_TRAIL_GAP_R）；張數另外算（HMA_FLIP_MAX_OPEN）；預設關閉
  HMA_FLIP_ENABLED: 'false',
  HMA_FLIP_MAX_OPEN: '3',
  HMA_FLIP_BE_R: '0',            // 0＝不移到成本（回測的「1.5R 後追蹤 1.5R」）
  HMA_FLIP_TRAIL_FROM_R: '1.5',
  HMA_FLIP_TRAIL_GAP_R: '1.5',
  // 每個策略只在這些週期判斷（逗號分隔，要包含在 BREAKOUT_INTERVALS 裡）；留空＝BREAKOUT_INTERVALS 全部
  BREAKOUT_TF: '',
  EMA_CROSS_TF: '',
  MACD_ZERO_TF: '',
  FAKEOUT_TF: '',
  VOL_BREAK_TF: '',
  SUPERTREND_TF: '',
  GOLDEN_CROSS_TF: '',
  RSI_REVERT_TF: '',
  HMA_FLIP_TF: '',
  // SMC 進場區的自動下單（false＝只推播不下單；突破／假突破這些另外的策略不受影響）
  SMC_AUTO_TRADE_ENABLED: 'true',
  // SMC 推播的「統整週期」過濾：上面兩層大結構同向＋上一層小結構同向（沒在回調）才推（src/smc/mtf-gate.js）
  SMC_MTF_FILTER: 'false',
  // SMC 只推這些週期的進場區（逗號分隔；留空＝全部）。其他週期照樣掃描（App／網頁看得到），只是不推播
  SMC_PUSH_INTERVALS: '',
  SMC_MTF_BLOCK_TTL_SEC: '900', // 被擋掉的進場區多久後再重新判斷一次（上面週期可能轉向）
  // SMC 推播模式：'plan'＝原本的進場區到價提醒；'coach'＝看盤教室的教練提醒（只說劇本到哪一步，不給進場價、不下單）
  SMC_PUSH_MODE: 'plan',
  COACH_BIAS_TF: '4h',           // 教練看大週期方向用哪個週期
  COACH_BARS: '500',             // 每次分析抓幾根已收盤 K 棒
  COACH_BATCH: '60',             // 每次 tick 最多分析幾組（幣 × 週期），其餘下次 tick 補（50 檔 × 3 週期，整點最多 3 個 tick 掃完）
  COACH_TOP: '50',               // 教練看 Bybit 成交額前幾名（加上 SMC_SYMBOLS 和 App 自己加的，worker/coach-coins.js）
  COACH_TTL_SEC: '259200',       // 同一次掃蕩的同一個提醒 3 天內只推一次
  COACH_ONLY_ALIGNED: 'true',    // 只推跟大週期同向的劇本（回測：同向每筆 -0.04～-0.05R，不分方向 -0.07～-0.19R）
};

/** 突破單、EMA 交叉單這類「另外的策略」（不是 SMC） */
const ALT_STRATEGIES = ['breakout', 'ema', 'macd', 'fakeout', 'vol', 'st', 'gc', 'rsi', 'hma'];
const STRATEGY_LABEL = {
  breakout: '突破單', ema: 'EMA 交叉單', macd: 'MACD 零軸單', fakeout: '假突破反手單',
  vol: '放量突破單', st: '超級趨勢單', gc: '黃金交叉單', rsi: 'RSI 回歸單', hma: 'HMA 翻轉單',
};
const STRATEGY_NAME = {
  breakout: '突破', ema: 'EMA 交叉', macd: 'MACD 零軸', fakeout: '假突破反手',
  vol: '放量突破', st: '超級趨勢', gc: '黃金交叉', rsi: 'RSI 回歸', hma: 'HMA 翻轉',
};
const SIGNAL_PREFIX = { breakout: 'bo', ema: 'ema', macd: 'macd', fakeout: 'fo', vol: 'vb', st: 'st', gc: 'gc', rsi: 'rsi', hma: 'hma' };
/** 每個策略的設定前綴（<前綴>_ENABLED 開關、<前綴>_TF 週期） */
const STRATEGY_CFG = {
  breakout: 'BREAKOUT', ema: 'EMA_CROSS', macd: 'MACD_ZERO', fakeout: 'FAKEOUT',
  vol: 'VOL_BREAK', st: 'SUPERTREND', gc: 'GOLDEN_CROSS', rsi: 'RSI_REVERT', hma: 'HMA_FLIP',
};
/** 不設止盈、靠保本＋追蹤停損出場的策略（其他是固定止盈、停損不動） */
const TRAIL_STRATEGIES = new Set(['ema', 'macd', 'st', 'gc', 'rsi', 'hma']);
/** 試跑的策略張數另外算（設定名＝張數上限），不佔 6 個順勢策略共用的 BREAKOUT_MAX_OPEN；其他策略都在 'main' 這一池 */
const SEPARATE_POOLS = { rsi: 'RSI_REVERT_MAX_OPEN', hma: 'HMA_FLIP_MAX_OPEN' };
const poolOf = (strategy) => (SEPARATE_POOLS[strategy] ? strategy : 'main');
/**
 * 下單用的 signal_id（也是 Bybit 的 orderLinkId，最長 36 字；止盈單還會再加「:leg:0」）。
 * 例：macd:PENDLE:s:6h:anrc（K 棒開盤時間用「第幾個小時」的 36 進位表示）
 */
function altSignalId(sig, interval, barOpen) {
  const base = sig.symbol.replace(/USDT$/, '');
  return `${SIGNAL_PREFIX[sig.strategy] ?? 'bo'}:${base}:${sig.dir === 'long' ? 'l' : 's'}:${interval}:${Math.floor(barOpen / 3_600_000).toString(36)}`;
}

/** SMC 只盯的幣（SMC_SYMBOLS，大寫）；空陣列＝不限制 */
const smcSymbols = (env) => String(cfg(env, 'SMC_SYMBOLS')).split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);

/** 要判斷的週期：BREAKOUT_INTERVALS（逗號分隔）優先，沒設就用 BREAKOUT_INTERVAL */
const breakoutIntervals = (env) => {
  const list = csv(cfg(env, 'BREAKOUT_INTERVALS'));
  return list.length ? list : [cfg(env, 'BREAKOUT_INTERVAL')];
};

/** 這個策略要不要在這個週期判斷：<前綴>_TF 留空＝全部週期 */
const strategyRunsOn = (env, strategy, interval) => {
  const only = csv(cfg(env, `${STRATEGY_CFG[strategy]}_TF`));
  return !only.length || only.includes(interval);
};

/** 回測驗證過的五組幣（2026-09），PEPE 在 Bybit 合約是 1000PEPEUSDT，先拿掉 */
const BREAKOUT_DEFAULT_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'LTCUSDT',
  'DOTUSDT', 'NEARUSDT', 'APTUSDT', 'ARBUSDT', 'OPUSDT',
  'SUIUSDT', 'TRXUSDT', 'ATOMUSDT', 'FILUSDT', 'INJUSDT', 'SEIUSDT', 'TIAUSDT', 'WLDUSDT', 'AAVEUSDT', 'UNIUSDT',
  'ETCUSDT', 'BCHUSDT', 'HBARUSDT', 'ICPUSDT',
  'FETUSDT', 'RENDERUSDT', 'STXUSDT', 'IMXUSDT', 'GRTUSDT', 'ALGOUSDT', 'SANDUSDT', 'MANAUSDT', 'AXSUSDT', 'CRVUSDT',
  'LDOUSDT', 'DYDXUSDT', 'JUPUSDT', 'ENAUSDT', 'ORDIUSDT',
  // 2026-09 另外兩組沒參與挑選策略的幣（樣本外驗證也成立）
  'XLMUSDT', 'VETUSDT', 'EGLDUSDT', 'THETAUSDT', 'XTZUSDT', 'NEOUSDT', 'KAVAUSDT', 'ZECUSDT', 'DASHUSDT', 'COMPUSDT',
  'SNXUSDT', 'IOTAUSDT', 'YFIUSDT', 'SUSHIUSDT', '1INCHUSDT',
  'GALAUSDT', 'CHZUSDT', 'ENSUSDT', 'APEUSDT', 'BLURUSDT', 'PENDLEUSDT', 'GMXUSDT', 'RUNEUSDT', 'KSMUSDT', 'ROSEUSDT',
  'CFXUSDT', 'ARUSDT', 'MINAUSDT', 'ONEUSDT', 'ZILUSDT',
];
const INTERVAL_MS = { '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000, '1d': 86_400_000 };

const cfg = (env, key) => env[key] ?? DEFAULTS[key];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 槓桿照評分線性插值：評分等於 MIN_SCORE（Worker 連看都不會看的下限）給
 * LEVERAGE_MIN 倍，100 分給 LEVERAGE_MAX 倍。分數不在這個範圍就夾住。
 */
function leverageForScore(env, score) {
  const min = Number(cfg(env, 'AUTO_TRADE_LEVERAGE_MIN'));
  const max = Number(cfg(env, 'AUTO_TRADE_LEVERAGE_MAX'));
  const floor = Number(cfg(env, 'MIN_SCORE'));
  if (!(max > min) || !(100 > floor)) return min;
  const t = clamp((score - floor) / (100 - floor), 0, 1);
  return Math.round(min + t * (max - min));
}

const csv = (v) => String(v).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const allowedDirections = (env) => csv(cfg(env, 'AUTO_TRADE_DIRECTIONS'));

/** BTC 同週期最後一根已收盤 K 棒是否在 EMA 之上；讀不到回傳 null。OKX 在前面：Cloudflare 的 IP 打 Binance／Bybit 常被擋 */
async function btcAboveEma(interval, period) {
  for (const id of ['okx', 'binance', 'bybit']) {
    try {
      const c = await PROVIDERS[id].fetchKlines('BTCUSDT', interval, { limit: period + 50 });
      const closed = c.slice(0, -1); // 最後一根還沒收盤
      const e = ema(closed.map((k) => k.close), period).at(-1);
      const last = closed.at(-1)?.close;
      if (Number.isFinite(e) && Number.isFinite(last)) return last > e;
    } catch { /* 換下一家 */ }
  }
  return null;
}

/*
 * KV 的 list 是最終一致的：剛寫入／刪除的 key 可能要等幾十秒才會出現在 list 裡。同一次執行裡
 * 連續下單時，後面的單會看不到前面剛開的部位——張數上限、「同一個幣只抱一張」都會失效
 * （2026-09-27 16:06 同一輪開了 3 張，突破／MACD 單變成 5 張，超過上限 3 張）。
 * 所以剛開／剛平的部位另外記在記憶體（跟著這個 KV 物件，2 分鐘內有效），查部位時一起算進去。
 */
const RECENT_MS = 120_000;
const recentWrites = new WeakMap();
function recentFor(kv) {
  if (!recentWrites.has(kv)) recentWrites.set(kv, new Map());
  const m = recentWrites.get(kv);
  const now = Date.now();
  for (const [k, v] of m) if (now - v.at > RECENT_MS) m.delete(k);
  return m;
}
async function putOpenPos(env, key, pos) {
  await env.SMC_KV.put(key, JSON.stringify(pos));
  recentFor(env.SMC_KV).set(key, { pos, at: Date.now() });
}
async function deleteOpenPos(env, key) {
  await env.SMC_KV.delete(key);
  recentFor(env.SMC_KV).set(key, { pos: null, at: Date.now() });
}

async function trackedPositions(env) {
  if (!env.SMC_KV) return [];
  const { keys } = await env.SMC_KV.list({ prefix: 'open-pos:' });
  const recent = recentFor(env.SMC_KV);
  const names = new Set(keys.map((k) => k.name));
  for (const [k, v] of recent) { if (v.pos) names.add(k); else names.delete(k); }
  const raws = await Promise.all([...names].map(async (n) => {
    const r = recent.get(n);
    return r?.pos ? r.pos : JSON.parse((await env.SMC_KV.get(n)) ?? 'null');
  }));
  return raws.filter(Boolean);
}

/** 所有部位停損打到時還會虧的金額加總；停損已經在成本價另一側的算 0 */
const openRiskAmount = (positions) => positions.reduce((sum, p) => {
  const perUnit = p.dir === 'long' ? p.entry - p.stop : p.stop - p.entry;
  return sum + (perUnit > 0 && p.qty > 0 ? perUnit * p.qty : 0);
}, 0);
const excludedPoiTypes = (env) => csv(cfg(env, 'AUTO_TRADE_EXCLUDE_POI'));

export default {
  async scheduled(event, env, ctx) {
    // 奇數分鐘只做輕量的即時追蹤（5/5 劇本到目標／打停損），偶數分鐘跑完整流程（裡面也會追蹤一次）
    if (event.cron === LIGHT_CRON) ctx.waitUntil(checkReady(env, { fetchKlines: fetchKlinesAny, postDiscord }).catch(() => {}).finally(() => flushDiscordLog(env).catch(() => {})));
    else ctx.waitUntil(run(env).finally(() => flushDiscordLog(env).catch(() => {})));
  },

  async fetch(request, env, ctx) {
    try {
      return await handleFetch(request, env, ctx);
    } catch (e) {
      // 沒有這層以前，任何一個 route 裡沒接住的例外都會變成 Cloudflare
      // 自己的「error code: 1101」錯誤頁——完全看不出是哪一行炸的，之前
      // 至少踩過兩次這個坑，每次都要先用假資料在本機重現才找得到原因。
      // 接住之後至少能直接看到真正的錯誤訊息跟 stack，不用再瞎猜。
      return json({ error: e.message, stack: e.stack }, { status: 500 });
    }
  },
};

async function handleFetch(request, env, ctx) {
    const url = new URL(request.url);
    // 幣種雷達（coin/）的「問 AI」：金鑰在 Worker，網頁帶使用者自己設的密碼（x-ai-token）
    if (url.pathname.startsWith('/ai/') && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-ai-token', 'access-control-max-age': '86400' } });
    }
    if (url.pathname === '/ai/ask') {
      if (request.method !== 'POST') return json({ error: '請用 POST' }, { status: 405 });
      // 餘額快用完時推播 Discord（記帳估算，一天最多一次）
      const notify = (content) => postDiscord(env, { content });
      return handleAiAsk(request, env, { cors: CORS_HEADERS, waitUntil: ctx?.waitUntil?.bind(ctx), notify });
    }
    if (url.pathname === '/ai/status') return json(await aiStatus(request, env), { headers: { 'cache-control': 'no-store' } });
    if (url.pathname === '/ai/budget') {
      if (request.method !== 'POST') return json({ error: '請用 POST' }, { status: 405 });
      const r = await aiSetBudget(request, env);
      return json(r.body, { status: r.status });
    }
    // 統整週期的檢查：/mtf-check?symbol=ETHUSDT&interval=6h&dir=short&provider=okx（部署後會自動打一次，查「讀不到資料」用）
    if (url.pathname === '/mtf-check') {
      const q = url.searchParams;
      const r = { symbol: (q.get('symbol') || 'BTCUSDT').toUpperCase(), interval: q.get('interval') || '15m', dir: q.get('dir') === 'short' ? 'short' : 'long', provider: q.get('provider') || 'bybit' };
      const upper = await Promise.all((UPPER_TFS[r.interval] ?? []).map(async (tf) => ({ tf, ...(await upperStructure(env, r, tf, new Map())) })));
      return json({ ...r, upper, gate: mtfGate(r.dir, upper) });
    }
    // 教練提醒的最近紀錄：SMC 道場 App（dojo/ 看盤教室）讀這裡，點一則就打開那個幣、那個週期的即時圖
    if (url.pathname === '/coach') {
      const raw = env.SMC_KV ? await env.SMC_KV.get(COACH_RECENT_KEY).catch(() => null) : null;
      let alerts = [];
      try { alerts = raw ? JSON.parse(raw) : []; } catch { alerts = []; }
      return json({ mode: cfg(env, 'SMC_PUSH_MODE'), symbols: smcSymbols(env), intervals: String(cfg(env, 'SMC_PUSH_INTERVALS')).split(',').map((x) => x.trim()).filter(Boolean), alerts }, { headers: { 'cache-control': 'no-store' } });
    }
    // SMC 教練 App：即時戰績（公開唯讀）、盯這單、交易日誌（要 App 密碼）
    if ((url.pathname === '/journal' || url.pathname === '/watch' || url.pathname === '/coach-auto' || url.pathname === '/coach-coins') && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type, x-app-token', 'access-control-max-age': '86400' } });
    }
    if (url.pathname === '/coach-live') return json(await coachLiveResponse(env), { headers: { 'cache-control': 'no-store' } });
    // 最近的 Discord 推播結果（成功／被限流／錯誤）
    if (url.pathname === '/discord-log') return json({ webhook: !!env.DISCORD_WEBHOOK_URL, log: env.SMC_KV ? JSON.parse((await env.SMC_KV.get('discord:log')) || '[]') : [] }, { headers: { 'cache-control': 'no-store' } });
    // 教練看哪些幣（成交額前 50＋主流 15＋App 自己加的）；GET 公開，POST 加／移要 App 密碼
    if (url.pathname === '/coach-coins') {
      if (request.method === 'POST' && !appTokenOk(request, env)) return json({ error: '密碼不對：用你設定過的 AI_TOKEN、AUTO_TRADE_TOKEN 或 APP_TOKEN 其中一個' }, { status: 401 });
      const r = await handleCoachCoins(request, env, { base: smcSymbols(env), topN: Number(cfg(env, 'COACH_TOP')), viaExecutor: coachUniverse(env) });
      return json(r.body, { status: r.status, headers: { 'cache-control': 'no-store' } });
    }
    // 每日戰報預覽（不推播）：/daily-report
    if (url.pathname === '/digest') return json(await runDigest(env, { executorCall, postDiscord, force: true, dry: true }), { headers: { 'cache-control': 'no-store' } });
    if (url.pathname === '/daily-report') return json(await maybeDailyReport(env, { executorCall, postDiscord, dry: true, force: true }), { headers: { 'cache-control': 'no-store' } });
    if (url.pathname === '/watch' || url.pathname === '/journal' || url.pathname === '/coach-auto') {
      if (!appTokenOk(request, env)) return json({ error: '密碼不對：用你設定過的 AI_TOKEN、AUTO_TRADE_TOKEN 或 APP_TOKEN 其中一個' }, { status: 401 });
      if (url.pathname === '/coach-auto') { const r = await handleCoachAuto(request, env, { executorCall }); return json(r.body, { status: r.status, headers: { 'cache-control': 'no-store' } }); }
      if (url.pathname === '/watch') { const r = await handleWatch(request, env); return json(r.body, { status: r.status, headers: { 'cache-control': 'no-store' } }); }
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 30));
      return json(await journalResponse(env, days, executorCall), { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/run') {
      const result = await run(env, { dry: url.searchParams.get('dry') === '1' });
      return json(result);
    }
    if (url.pathname === '/status') {
      // 這裡刻意固定讀 GitHub 那份（不管 WORKER_SCAN_ENABLED 有沒有開），
      // 讓 /status 維持是一個「秒回」的輕量檢查，不會因為呼叫它而觸發一次
      // 完整掃描。真正在跑的資料源看 workerScanEnabled 這個欄位就知道。
      const market = await getMarket(env).catch((e) => ({ error: e.message }));
      const workerScanEnabled = cfg(env, 'WORKER_SCAN_ENABLED') === 'true';
      // 只讀 KV，不會觸發真正的掃描——用來確認「分批掃描到底有沒有照
      // WORKER_SCAN_BATCH_INTERVAL_MIN 在跑、涵蓋到候選池多少比例」，
      // 不用另外查 Cloudflare 後台。
      let workerScanCache = null;
      if (workerScanEnabled && env.SMC_KV) {
        const configuredIntervals = cfg(env, 'WORKER_SCAN_INTERVAL').split(',').map((s) => s.trim()).filter(Boolean);
        const metaRaw = await env.SMC_KV.get(WORKER_SCAN_META_KEY).catch(() => null);
        const metaByInterval = parseScanMeta(metaRaw, configuredIntervals);
        if (Object.keys(metaByInterval).length) {
          const rowsRaw = await env.SMC_KV.get(WORKER_SCAN_ROWS_KEY).catch(() => null);
          const rows = parseScanRows(rowsRaw, configuredIntervals);
          const entries = Object.entries(metaByInterval);
          // 有多個週期（WORKER_SCAN_INTERVAL 逗號分隔）時，每個週期是各自
          // 分開輪流掃描的，所以每個週期都有自己的 lastBatchAt／診斷欄位——
          // perInterval 逐一列出；下面幾個頂層欄位則是取「最新更新的那個
          // 週期」當代表，方便一眼看整體狀態。
          const latestEntry = entries.reduce(
            (a, b) => (!a || new Date(b[1].lastBatchAt) > new Date(a[1].lastBatchAt) ? b : a),
            null,
          );
          const latest = latestEntry?.[1] ?? null;
          workerScanCache = {
            lastBatchAt: latest?.lastBatchAt ?? null,
            lastBatchAgeMinutes: latest ? Math.round((Date.now() - new Date(latest.lastBatchAt).getTime()) / 60000) : null,
            provider: latest?.provider ?? null,
            coveredSymbols: Object.keys(rows).length,
            poolTotal: latest?.poolTotal ?? null,
            // coveredSymbols 是 0 的時候，靠這幾個欄位分辨是「這一批真的都沒
            // 通過門檻」還是「資料源這批幾乎都要不到資料」（lastBatchErrors
            // 接近 lastBatchScanned 就是後者——這種情況調 WORKER_SCAN_MIN_SCORE
            // 沒有用，要查的是資料源本身）。這些數字是最新更新那個週期的，
            // 其他週期各自的數字看 perInterval。
            lastBatchScanned: latest?.lastBatchScanned ?? null,
            lastBatchSkippedLowVolatility: latest?.lastBatchSkippedLowVolatility ?? null,
            lastBatchErrors: latest?.lastBatchErrors ?? null,
            lastBatchQualified: latest?.lastBatchQualified ?? null,
            lastBatchSampleError: latest?.lastBatchSampleError ?? null,
            perInterval: entries.map(([interval, m]) => ({
              interval,
              lastBatchAt: m.lastBatchAt,
              lastBatchAgeMinutes: Math.round((Date.now() - new Date(m.lastBatchAt).getTime()) / 60000),
              provider: m.provider,
              poolTotal: m.poolTotal,
              lastBatchErrors: m.lastBatchErrors ?? null,
              lastBatchQualified: m.lastBatchQualified ?? null,
            })),
          };
        }
      }
      return json({
        ok: true,
        marketUrl: cfg(env, 'MARKET_URL'),
        minScore: Number(cfg(env, 'MIN_SCORE')),
        workerScanEnabled,
        workerScanTop: workerScanEnabled ? Number(cfg(env, 'WORKER_SCAN_TOP')) : null,
        workerScanBatchSize: workerScanEnabled ? Number(cfg(env, 'WORKER_SCAN_BATCH_SIZE')) : null,
        workerScanBatchIntervalMin: workerScanEnabled ? Number(cfg(env, 'WORKER_SCAN_BATCH_INTERVAL_MIN')) : null,
        workerScanMinScore: workerScanEnabled ? Number(cfg(env, 'WORKER_SCAN_MIN_SCORE')) : null,
        workerScanConcurrency: workerScanEnabled ? Number(cfg(env, 'WORKER_SCAN_CONCURRENCY')) : null,
        workerScanCache,
        market: market.error
          ? market
          : {
              generatedAt: market.generatedAt,
              ageMinutes: Math.round((Date.now() - new Date(market.generatedAt).getTime()) / 60000),
              interval: market.interval,
              waiting: market.rows.filter((r) => r.valid && r.status === 'waiting').length,
              ready: market.rows.filter((r) => r.valid && r.status === 'ready').length,
            },
        hasWebhook: !!env.DISCORD_WEBHOOK_URL,
        hasKv: !!env.SMC_KV,
      });
    }
    // 唐奇安通道組合：現在持有、上一次調倉；?preview=1 用最新資料算一次目標（不下單）
    if (url.pathname === '/dc/status') return json(await handleDonchianStatus(env, url, { executorCall }), { headers: { 'cache-control': 'no-store' } });
    if (url.pathname === '/auto-trade/status') {
      const hasExecutor = !!(env.EXECUTOR_URL && env.EXECUTOR_HMAC_SECRET);
      // 多週期上線後訊號變多，同時間可能有更多部位在開——加上帳戶餘額跟
      // 追蹤中的部位數，排查「[110007] ab not enough for new order」這種
      // 下單失敗時，才能直接看出是保證金真的被既有部位佔滿，還是別的問題，
      // 不用再另外查 Bybit 後台。只讀，不會因為查狀態就多下單。
      let wallet = null;
      if (hasExecutor) {
        wallet = await executorCall(env, 'GET', '/balance').catch((e) => ({ error: e.message }));
      }
      const openPositions = env.SMC_KV ? await env.SMC_KV.list({ prefix: 'open-pos:' }).then((r) => r.keys.map((k) => k.name)) : [];
      // ?detail=1 才會多花 KV 讀取把每筆追蹤中部位的完整內容（含分批出場
      // 階梯 ladder、裡面每一段有沒有掛失敗的 error）印出來，排查「有停損
      // 沒止盈」這種問題時不用再靠螢幕截圖用猜的，直接看得到是哪一段、
      // 為什麼失敗。預設不帶，維持原本輕量、唯讀的行為。
      const detail = url.searchParams.get('detail') === '1';
      let positions;
      if (detail && env.SMC_KV) {
        positions = await Promise.all(openPositions.map(async (key) => {
          const raw = await env.SMC_KV.get(key);
          return raw ? JSON.parse(raw) : null;
        }));
      }
      return json({
        enabled: await isAutoTradeEnabled(env),
        hasKeys: hasExecutor,
        mode: hasExecutor ? (await executorMode(env)) ?? 'unknown' : 'none',
        riskPct: Number(cfg(env, 'AUTO_TRADE_RISK_PCT')),
        leverageMin: Number(cfg(env, 'AUTO_TRADE_LEVERAGE_MIN')),
        leverageMax: Number(cfg(env, 'AUTO_TRADE_LEVERAGE_MAX')),
        maxMarginPct: Number(cfg(env, 'AUTO_TRADE_MAX_MARGIN_PCT')),
        directions: allowedDirections(env),
        excludePoi: excludedPoiTypes(env),
        maxOpenRiskPct: Number(cfg(env, 'AUTO_TRADE_MAX_OPEN_RISK_PCT')),
        minStopPct: Number(cfg(env, 'AUTO_TRADE_MIN_STOP_PCT')),
        minSizePct: Number(cfg(env, 'AUTO_TRADE_MIN_SIZE_PCT')),
        minTp1R: Number(cfg(env, 'AUTO_TRADE_MIN_TP1_RR')),
        btcTrendEma: Number(cfg(env, 'AUTO_TRADE_BTC_TREND_EMA')),
        breakout: {
          enabled: cfg(env, 'BREAKOUT_ENABLED') === 'true',
          interval: cfg(env, 'BREAKOUT_INTERVAL'),
          intervals: breakoutIntervals(env),
          riskPct: Number(cfg(env, 'BREAKOUT_RISK_PCT')),
          maxOpen: Number(cfg(env, 'BREAKOUT_MAX_OPEN')),
          maxSameDir: Number(cfg(env, 'BREAKOUT_MAX_SAME_DIR')),
          lookback: Number(cfg(env, 'BREAKOUT_LOOKBACK')),
          stopAtr: Number(cfg(env, 'BREAKOUT_STOP_ATR')),
          tpR: Number(cfg(env, 'BREAKOUT_TP_R')),
          leverage: Number(cfg(env, 'BREAKOUT_LEVERAGE')),
          directions: csv(cfg(env, 'BREAKOUT_DIRECTIONS')),
          symbols: breakoutSymbols(env).length,
          lastCheckedBar: env.SMC_KV ? await env.SMC_KV.get(`breakout:done:${cfg(env, 'BREAKOUT_INTERVAL')}`).then((v) => (v ? new Date(Number(v)).toISOString() : null)) : null,
          lastCheckedBars: env.SMC_KV ? Object.fromEntries(await Promise.all(breakoutIntervals(env).map(async (iv) => [iv, await env.SMC_KV.get(`breakout:done:${iv}`).then((v) => (v ? new Date(Number(v)).toISOString() : null))]))) : null,
        },
        fakeout: { enabled: cfg(env, 'FAKEOUT_ENABLED') === 'true' },
        macdZero: {
          enabled: cfg(env, 'MACD_ZERO_ENABLED') === 'true',
          stopAtr: Number(cfg(env, 'MACD_ZERO_STOP_ATR')),
          management: emaCrossManagement(env),
        },
        emaCross: {
          enabled: cfg(env, 'EMA_CROSS_ENABLED') === 'true',
          fast: Number(cfg(env, 'EMA_CROSS_FAST')),
          slow: Number(cfg(env, 'EMA_CROSS_SLOW')),
          stopAtr: Number(cfg(env, 'EMA_CROSS_STOP_ATR')),
          management: emaCrossManagement(env),
        },
        openRiskPct: wallet?.totalWalletBalance > 0
          ? Number(((openRiskAmount(await trackedPositions(env)) / wallet.totalWalletBalance) * 100).toFixed(2))
          : null,
        wallet,
        regime: env.SMC_KV ? JSON.parse((await env.SMC_KV.get(REGIME_KEY)) ?? 'null') : null,
        trackedOpenPositions: openPositions.length,
        openPositions,
        ...(detail ? { positions } : {}),
      });
    }
    if (url.pathname === '/auto-trade/on' || url.pathname === '/auto-trade/off') {
      if (!env.AUTO_TRADE_TOKEN || url.searchParams.get('token') !== env.AUTO_TRADE_TOKEN) {
        return new Response('未授權：token 錯誤，或還沒設定 AUTO_TRADE_TOKEN 這個 secret。', { status: 403, headers: CORS_HEADERS });
      }
      if (!env.SMC_KV) return new Response('沒有設定 SMC_KV，無法記住開關狀態。', { status: 500, headers: CORS_HEADERS });
      const enable = url.pathname === '/auto-trade/on';
      await env.SMC_KV.put('auto-trade:enabled', String(enable));
      return new Response(
        enable ? `✅ 自動下單已開啟（Executor 目前接：${modeLabel(await executorMode(env))}）` : '⛔ 自動下單已關閉',
        { headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS_HEADERS } },
      );
    }
    return new Response(
      'SMC 即時進場守門員\n\n' +
        '  GET /status         檢查設定與資料新鮮度\n' +
        '  GET /run            立刻執行一次（?dry=1 只看結果不推播）\n' +
        '  GET /auto-trade/status        查看自動下單開關（唯讀，不需要 token）\n' +
        '  GET /auto-trade/on?token=xxx  開啟自動下單（Demo 或真錢看 Executor 的 LIVE_TRADING）\n' +
        '  GET /auto-trade/off?token=xxx 關閉自動下單\n',
      { headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
}

// App（跟這支 Worker不同網域）要能直接用 fetch() 打 /auto-trade/* 這幾個端點，
// 才能在 App 裡放開關按鈕，不用手動貼網址；這裡的資訊本來就設計成公開唯讀
// 或需要 token 才能寫，加開 CORS 不會多暴露什麼。
const CORS_HEADERS = { 'access-control-allow-origin': '*' };
const json = (o, init = {}) => new Response(JSON.stringify(o, null, 2), { ...init, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...init.headers } });

/* ------------------------------------------------------------------ 主流程 */

async function run(env, { dry = false } = {}) {
  const t0 = Date.now();

  // 部位關閉偵測跟這次掃描的新訊號完全獨立，放在 market.json 新鮮度檢查
  // 之前執行——不然 market.json 剛好太舊的那幾分鐘，已經開倉的部位就算真的
  // 平倉了也不會被通知到。停損的移動（成本價／追蹤）也一樣獨立，接在關閉
  // 偵測後面：先把已經不在的部位清掉，剩下的才需要考慮搬停損。
  const closedPositions = dry ? { checked: 0, closed: 0 } : await checkClosedPositions(env).catch(() => ({ checked: 0, closed: 0, error: true }));
  const trailingStops = dry ? { checked: 0, moved: 0 } : await updateTrailingStops(env).catch(() => ({ checked: 0, moved: 0, error: true }));
  // 4 小時突破策略跟 SMC 訊號互相獨立（不看 market.json），每根 4h K 棒收盤後判斷一次
  // BTC 大方向（worker/regime.js，2026-10-25 使用者決定）：8 個策略只開跟 BTC 4h 超級趨勢同邊的新單，反方向的單直接平掉
  const regime = await btcRegime(env, { fetchKlines: fetchKlinesAny }).catch(() => null);
  const regimeEnforce = dry ? null : await enforceRegime(env, regime, { trackedPositions, executorCall, postDiscord }).catch((e) => ({ error: e.message }));
  // 真錢副本：平倉偵測、追蹤停損、大方向反向平倉也各跑一次（KV 有 live: 前綴，跟 Demo 分開）
  const live = liveMirrorEnv(env);
  const liveMirror = live && !dry ? {
    closed: await checkClosedPositions(live).catch((e) => ({ error: e.message })),
    trailing: await updateTrailingStops(live).catch((e) => ({ error: e.message })),
    regime: await enforceRegime(live, regime, { trackedPositions, executorCall, postDiscord: livePost(postDiscord) }).catch((e) => ({ error: e.message })),
    catchUp: await liveCatchUp(env, live, regime).catch((e) => ({ error: e.message })),
    rescan: await liveRescan(env, live, regime).catch((e) => ({ error: e.message })),
  } : null;
  const breakout = await runBreakout(env, { dry, regime }).catch((e) => ({ error: e.message }));
  // 唐奇安通道組合（Demo 試跑）：每天 UTC 00:20 之後調倉一次（worker/donchian.js）
  const donchian = dry ? null : await runDonchian(env, { executorCall, getPrices, postDiscord, isAutoTradeEnabled, executorMode, trackedPositions }).catch((e) => ({ error: e.message }));
  // 教練提醒（SMC_PUSH_MODE=coach）：自己抓 K 棒判斷，跟 market.json 無關
  const coach = await runCoach(env, { dry }).catch((e) => ({ error: e.message }));
  // 教練自動下單（App 開關，預設關）：對帳、煞車、下新單
  // 超級趨勢等教練找進場點：先處理（同一個劇本教練自己也想下的話，交易所那邊會因為已經有倉位而跳過）
  const trendFill = dry ? null : await fillTrendFromCoach(env, { candidates: coach?.autoCandidates || [], executorCall, postDiscord, getPrices }).catch((e) => ({ error: e.message }));
  const coachCands = (coach?.autoCandidates || []).filter((c) => !coach.coachSyms || coach.coachSyms.includes(c.sym));
  const coachAuto = await runCoachAuto(env, { candidates: coachCands, executorCall, postDiscord, fetchKlines: fetchKlinesAny, dry }).catch((e) => ({ error: e.message }));
  const trendLive = dry ? null : await manageTrendLive(env, { executorCall, postDiscord, getPrices }).catch((e) => ({ error: e.message }));
  if (coach) { delete coach.autoCandidates; delete coach.coachSyms; }
  // 5/5 劇本即時追蹤（偶數分鐘這裡一次、奇數分鐘 scheduled 另外一次）
  const live5 = dry ? null : await checkReady(env, { fetchKlines: fetchKlinesAny, postDiscord }).catch((e) => ({ error: e.message }));
  // App 的「盯這單」：每次排程都看一次
  const watches = await checkWatches(env, { fetchKlines: fetchKlinesAny, postDiscord, intervalToMs, dry }).catch((e) => ({ error: e.message }));
  // 每日戰報：台灣時間每天早上 8 點（UTC 00:00～00:30 之間第一次排程）推一次（安靜模式下不推）
  const daily = await maybeDailyReport(env, { executorCall, postDiscord, dry }).catch((e) => ({ error: e.message }));
  // 兩天報告＋緊急警報（worker/notify.js）：權益快照每小時一筆、緊急檢查 10 分鐘一次
  if (!dry) await runDigest(env, { executorCall, postDiscord }).catch(() => {});

  const market = await getFreshMarket(env);
  const ageMin = (Date.now() - new Date(market.generatedAt).getTime()) / 60000;
  // 教練模式：照樣更新掃描結果（App 用），但不推原本的進場區到價提醒
  if (cfg(env, 'SMC_PUSH_MODE') === 'coach') return { mode: 'coach', liveMirror, coach, coachAuto, trendFill, trendLive, live5, watches, daily, ageMinutes: Math.round(ageMin), closedPositions, trailingStops, breakout, donchian, regime: regime ? { dir: regime.dir, bar: new Date(regime.bar).toISOString(), stale: regime.stale } : null, regimeEnforce };
  if (ageMin > Number(cfg(env, 'MAX_MARKET_AGE_MIN'))) {
    return { skipped: 'market-too-old', ageMinutes: Math.round(ageMin), liveMirror, closedPositions, trailingStops, breakout, donchian, regime: regime ? { dir: regime.dir, bar: new Date(regime.bar).toISOString(), stale: regime.stale } : null, regimeEnforce };
  }

  const minScore = Number(cfg(env, 'MIN_SCORE'));
  const nearPct = Number(cfg(env, 'NEAR_PCT'));
  const only = smcSymbols(env);
  const pushIvs = String(cfg(env, 'SMC_PUSH_INTERVALS')).split(',').map((x) => x.trim()).filter(Boolean);
  const watch = market.rows.filter((r) => r.valid && r.status === 'waiting' && r.score >= minScore && (!only.length || only.includes(r.symbol))
    && (!pushIvs.length || pushIvs.includes(r.interval)));
  if (!watch.length) return { checked: 0, alerts: 0, ageMinutes: Math.round(ageMin), liveMirror, closedPositions, trailingStops, breakout, donchian, regime: regime ? { dir: regime.dir, bar: new Date(regime.bar).toISOString(), stale: regime.stale } : null, regimeEnforce };

  const prices = await getPrices(watch.map((r) => r.symbol));
  const hits = [];

  for (const r of watch) {
    const p = prices[r.symbol];
    if (!p) continue;
    // 多單：價格跌到進場價（或已很接近）；空單相反
    const reached = r.dir === 'long'
      ? p <= r.entry * (1 + nearPct / 100)
      : p >= r.entry * (1 - nearPct / 100);
    if (!reached) continue;
    // 已經穿過停損就不必再提醒，劇本已經失效
    const blown = r.dir === 'long' ? p <= r.stop : p >= r.stop;
    if (blown) continue;
    hits.push({ row: r, price: p });
  }

  const autoTradeOn = await isAutoTradeEnabled(env);
  const sent = [];
  const blocked = [];
  const gateOn = cfg(env, 'SMC_MTF_FILTER') === 'true';
  const structCache = new Map();
  const fresh = [];
  for (const hit of hits) {
    const key = `hit:${hit.row.symbol}:${hit.row.interval}:${hit.row.dir}:${hit.row.entry}`;
    if (env.SMC_KV) {
      if (await env.SMC_KV.get(key)) continue;
      if (gateOn && await env.SMC_KV.get(`mtfblock:${key}`)) { blocked.push(`${hit.row.symbol} ${hit.row.interval} ${hit.row.dir}（剛判斷過，上面週期不同向）`); continue; }
    }
    // 統整週期：上面兩層不同向（或上一層還在回調）就不推
    if (gateOn) {
      const upper = await Promise.all((UPPER_TFS[hit.row.interval] ?? []).map(async (tf) => ({ tf, ...(await upperStructure(env, hit.row, tf, structCache)) })));
      hit.gate = mtfGate(hit.row.dir, upper);
      if (!hit.gate.pass) {
        blocked.push(`${hit.row.symbol} ${hit.row.interval} ${hit.row.dir}：${hit.gate.lines.join('；')}`);
        if (env.SMC_KV && !dry) await env.SMC_KV.put(`mtfblock:${key}`, '1', { expirationTtl: Number(cfg(env, 'SMC_MTF_BLOCK_TTL_SEC')) });
        continue;
      }
    }
    fresh.push({ hit, key });
  }
  // 同一個幣、同方向、這一輪同時到價的好幾個週期 → 合併成一則（主訊息用分數最高的那個）
  const groups = new Map();
  for (const f of fresh) {
    const g = `${f.hit.row.symbol}:${f.hit.row.dir}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(f);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.hit.row.score - a.hit.row.score);
    const { hit } = group[0];
    const others = group.slice(1).map((x) => x.hit);
    let autoTrade = null;
    if (!dry) {
      // 跟 Discord 通知共用同一個去重 key：同一個進場區只會下單一次，
      // 不會因為 Worker 每 2 分鐘重跑就對同一個訊號重複下單。
      if (autoTradeOn) autoTrade = await autoTradeOrder(env, hit);
      await postDiscord(env, buildEmbed(hit, market, autoTrade, autoTrade ? await executorMode(env) : null, env, others));
      if (env.SMC_KV) for (const x of group) await env.SMC_KV.put(x.key, String(Date.now()), { expirationTtl: Number(cfg(env, 'ALERT_TTL_SEC')) });
    }
    sent.push(`${hit.row.symbol} ${hit.row.dir} @ ${hit.price}${others.length ? `（合併 ${[hit, ...others].map((x) => x.row.interval).join('＋')}）` : ''}${autoTrade?.orderId ? ' 🤖已下單' : ''}`);
  }

  return {
    checked: watch.length,
    reached: hits.length,
    alerts: sent.length,
    sent,
    ...(gateOn ? { mtfBlocked: blocked } : {}),
    autoTradeOn,
    liveMirror,
    closedPositions,
    trailingStops,
    breakout,
    ageMinutes: Math.round(ageMin),
    ms: Date.now() - t0,
    dry,
  };
}

/* -------------------------------------------------------------- 資料來源 */

async function getMarket(env) {
  const res = await fetch(cfg(env, 'MARKET_URL'), { cf: { cacheTtl: 120, cacheEverything: true } });
  if (!res.ok) throw new Error(`market.json HTTP ${res.status}`);
  return res.json();
}

const WORKER_SCAN_ROWS_KEY = 'worker-scan:rows';
const WORKER_SCAN_META_KEY = 'worker-scan:meta';
const WORKER_SCAN_CURSOR_KEY = 'worker-scan:cursor';

/**
 * 支援多週期之前，worker-scan:meta 是攤平的單一物件（{provider, interval,
 * lastBatchAt, ...}），不是「週期 → meta」的巢狀結構。升級後如果 KV 裡
 * 還留著這種舊格式，Object.entries() 會把 provider/interval 這些欄位名
 * 誤判成「週期名稱」，而且舊格式裡某些欄位的值本來就會是 null（例如
 * lastBatchSampleError），對 null 取 .lastBatchAt 會直接丟例外炸掉整個
 * request——實測部署後 /status、/run 全部回 500 就是這個問題。
 * 偵測格式不符就當成沒掃過（回傳空物件），讓系統用新格式從頭累積，
 * 比硬解析猜測舊資料該對應到哪個新設定的週期安全。
 * 另外，如果 WORKER_SCAN_INTERVAL 後來把某個週期拿掉了（例如原本開了
 * 3m/15m，後來覺得雜訊太多改回只留 30m/1h/4h），KV 裡屬於那個週期的舊
 * meta 不會自動消失——不主動濾掉的話，/status 的 perInterval 會一直
 * 顯示一個已經不會再更新、早就過期的週期，容易誤導。傳入目前設定的
 * intervals 清單，濾掉不在清單裡的週期。
 */
function parseScanMeta(metaRaw, intervals) {
  if (!metaRaw) return {};
  let meta;
  try { meta = JSON.parse(metaRaw); } catch { return {}; }
  const looksValid = meta && typeof meta === 'object'
    && Object.values(meta).every((m) => m && typeof m === 'object' && typeof m.lastBatchAt === 'string');
  if (!looksValid) return {};
  return intervals ? Object.fromEntries(Object.entries(meta).filter(([iv]) => intervals.includes(iv))) : meta;
}

/**
 * 支援多週期之前，worker-scan:rows 是用裸 symbol 當 key；現在改成
 * `${interval}::${symbol}`（見 scanRowKey）避免不同週期的同一個 symbol
 * 互相覆蓋。升級後 KV 裡如果還留著舊格式的 key（沒有 "::"），直接濾掉
 * ——不然這些資料格式對不上，卻會被 Object.values() 當成正常的計畫，
 * 混進 run() 的監看名單，用不知道是哪個週期、可能早就過期的進場價／
 * 停損價去比對現價，非常危險。
 *
 * 同樣，WORKER_SCAN_INTERVAL 拿掉某個週期之後，屬於那個週期的舊
 * `${interval}::${symbol}` 資料也要濾掉——不然已經不想再看的短週期
 * 計畫（例如刻意拿掉的 3m/15m）會一直卡在累積結果裡，永遠不會被下一批
 * 掃描更新或清掉，卻仍然混進 run() 的監看名單，可能觸發推播或下單。
 * 傳入目前設定的 intervals 清單才會做這層過濾；不傳就只做格式檢查
 * （呼叫端還沒讀到 intervals 設定的極少數情況）。
 */
function parseScanRows(rowsRaw, intervals) {
  if (!rowsRaw) return {};
  let rows;
  try { rows = JSON.parse(rowsRaw); } catch { return {}; }
  if (!rows || typeof rows !== 'object') return {};
  return Object.fromEntries(Object.entries(rows).filter(([k]) => {
    const sep = k.indexOf('::');
    if (sep < 0) return false;
    return !intervals || intervals.includes(k.slice(0, sep));
  }));
}

/**
 * 同樣的道理，worker-scan:cursor 以前是單一數字（字串形式），現在改成
 * `{ [interval]: number }`。JSON.parse 一個數字字串會得到 JS 數字（不是
 * 物件），如果直接照舊格式沿用，之後對它寫入 cursorByInterval[interval]
 * = ... 在 strict mode 下會丟「Cannot create property on number」的例外
 * ——所以一樣要先驗證格式，不是物件就當成沒有游標，從頭開始算。
 */
function parseScanCursor(cursorRaw) {
  if (!cursorRaw) return {};
  let cursor;
  try { cursor = JSON.parse(cursorRaw); } catch { return {}; }
  return cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {};
}

/**
 * 支援多個進場週期（WORKER_SCAN_INTERVAL 可以是逗號分隔的清單，例如
 * "3m,15m,30m,1h"）之後，同一個 symbol 在不同週期會有不同的計畫，
 * 存進 worker-scan:rows 時要用「週期+symbol」當 key，不然不同週期的
 * 計畫會互相覆蓋掉。
 */
const scanRowKey = (interval, symbol) => `${interval}::${symbol}`;

/** K 棒收盤後等多久才重掃：剛收盤那幾秒，交易所有時還沒把新 K 棒生出來 */
const SCAN_CLOSE_DELAY_MS = 60_000;
/** 「收盤才重掃」模式下，最久多少分鐘一定補掃一次（日線一天才收一次，太久沒掃會被當成資料過期） */
const SCAN_MAX_AGE_MIN = 120;

/**
 * 某個週期「從什麼時候開始該重掃」，還不用重掃就回傳 null。
 * - 候選池一批就裝得下（meta.poolTotal <= batchSize）：有新的 K 棒收盤
 *   （而且收盤滿 SCAN_CLOSE_DELAY_MS）才重掃；上一批有資料抓失敗的，隔
 *   intervalMin 分鐘補掃；超過 SCAN_MAX_AGE_MIN 也補掃。
 * - 候選池要分好幾批才掃得完：照舊每 intervalMin 分鐘算下一批。
 * 回傳值拿來排序：越早到期的越先處理，不會有週期一直被插隊餓死。
 */
function scanDueAt(meta, interval, { intervalMin, batchSize, now }) {
  if (!meta) return 0;
  const last = new Date(meta.lastBatchAt).getTime();
  const everyMin = last + intervalMin * 60000;
  const ms = intervalToMs(interval);
  // 週線以上的 K 棒邊界不是從 1970-01-01 起算的整數倍，不適用收盤判斷
  if (meta.poolTotal > 0 && meta.poolTotal <= batchSize && ms <= 86_400_000) {
    const readyAt = Math.floor((now - SCAN_CLOSE_DELAY_MS) / ms) * ms + SCAN_CLOSE_DELAY_MS;
    if (last < readyAt) return readyAt;
    if (meta.lastBatchErrors > 0 && now >= everyMin) return everyMin;
    const maxAge = last + SCAN_MAX_AGE_MIN * 60000;
    return now >= maxAge ? maxAge : null;
  }
  return now >= everyMin ? everyMin : null;
}

/**
 * 把 SMC_KV 裡累積的批次結果組成跟 data/market.json 一樣的結構。
 * meta 現在是「每個週期各自的 meta」（{ [interval]: {...} }），因為每個
 * 週期是分開輪流掃描的；用最新一次的那個週期的 meta 當代表（provider、
 * generatedAt 這些欄位本來就只是給人看的摘要，真正要看的資料在 rows，
 * 每一列都自己帶著 interval 欄位）。
 */
function assembleMarket(metaByInterval, rows) {
  const metas = Object.values(metaByInterval);
  const latest = metas.reduce((a, b) => (!a || new Date(b.lastBatchAt) > new Date(a.lastBatchAt) ? b : a), null);
  return {
    generatedAt: latest?.lastBatchAt ?? null,
    provider: latest?.provider ?? null,
    interval: metas.map((m) => m.interval).join(','),
    htfInterval: latest?.htfInterval ?? null,
    universe: latest?.poolTotal ?? null,
    rows: Object.values(rows),
  };
}

/** UTF-8 安全的 base64 編碼／解碼——GitHub Contents API 的 content 欄位是 base64，
 *  但市場資料裡的中文欄位（regimeZh 等）用 btoa/atob 直接轉會壞掉，要先過 TextEncoder。 */
function b64EncodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function b64DecodeUtf8(b64) {
  const binary = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * 把 Worker 自己累積的掃描結果透過 GitHub Contents API 寫回 data/market.json，
 * 讓 App 網站「全市場掃描」頁面也能即時更新，不用再等 GitHub Actions 那個
 * 會被排程節流的排程。選用功能：沒設定 GITHUB_API_TOKEN 就完全不會嘗試。
 *
 * 資金費率／未平倉量（`row.deriv`）是 GitHub Actions 那份才會另外去抓的，
 * Worker 自己的掃描沒有算這個——寫入前先讀舊檔，把舊資料裡每個標的的
 * `deriv` 原封不動接到新資料同一個標的上，沒對到的就沒有這欄（UI 會顯示
 * 「—」，不是壞掉）。
 */
async function publishMarketToGitHub(env, rows, meta) {
  if (!env.GITHUB_API_TOKEN) return { skipped: 'no-token' };
  const repo = cfg(env, 'GITHUB_REPO');
  const path = cfg(env, 'GITHUB_MARKET_PATH');
  const url = `https://api.github.com/repos/${repo}/contents/${path}`;
  const headers = {
    'Authorization': `Bearer ${env.GITHUB_API_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'smc-signals-worker',
  };
  try {
    const getRes = await fetch(url, { headers });
    if (!getRes.ok) throw new Error(`GitHub GET ${getRes.status}`);
    const file = await getRes.json();
    const existing = JSON.parse(b64DecodeUtf8(file.content));
    const derivBySymbol = new Map((existing.rows ?? []).filter((r) => r.deriv).map((r) => [r.symbol, r.deriv]));

    const merged = rows.map((r) => (derivBySymbol.has(r.symbol) ? { ...r, deriv: derivBySymbol.get(r.symbol) } : r));
    const ready = merged.filter((r) => r.status === 'ready' && r.valid).length;
    const waiting = merged.filter((r) => r.status === 'waiting' && r.valid).length;
    const out = {
      generatedAt: meta.lastBatchAt,
      provider: meta.provider,
      interval: meta.interval,
      htfInterval: meta.htfInterval,
      universe: merged.length,
      poolTotal: meta.poolTotal,
      universeSymbols: merged.map((r) => r.symbol),
      scanned: merged.length,
      skippedLowVolatility: 0,
      minScore: Number(cfg(env, 'WORKER_SCAN_MIN_SCORE')),
      counts: { ready, waiting, total: merged.length },
      rows: merged,
    };

    const putRes = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `chore: Worker 即時更新市場掃描（${merged.length} 檔）`,
        content: b64EncodeUtf8(JSON.stringify(out)),
        sha: file.sha,
      }),
    });
    if (!putRes.ok) throw new Error(`GitHub PUT ${putRes.status}`);
    return { ok: true, rows: merged.length };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * 讀「這次要用哪份市場掃描結果」：預設沿用 GitHub Actions 算好的
 * data/market.json（每小時排程，GitHub 免費版實際上常常是 2～4 小時一次）；
 * 開啟 WORKER_SCAN_ENABLED 後改成 Worker 自己即時算一份，只給這支 Worker
 * 自己的即時比價／自動下單用，不會寫回 data/market.json，App 網站看到的
 * 全市場掃描頁面不受影響。
 *
 * 分批架構（細節見檔案開頭的說明）：候選池 WORKER_SCAN_TOP 檔，每次真的
 * 重新掃描只算 WORKER_SCAN_BATCH_SIZE 檔（用 SMC_KV 記住掃到候選池的第幾
 * 個位置，下次接著算，繞一圈就等於整個候選池都更新過），結果累積進
 * worker-scan:rows；還沒輪到下一批的 tick 直接沿用累積的結果，不會真的
 * 打任何外部 API。
 *
 * 累積用的門檻刻意跟「要不要推播／下單」的門檻（MIN_SCORE）分開：掃描這
 * 一步只濾掉根本沒有有效計畫的（SCAN_MIN_SCORE，預設 0），跟 GitHub
 * Actions 那份 data/market.json 的做法一致——存全部有效計畫，篩選留到
 * 之後那一層。如果掃描這一步就直接套用 MIN_SCORE，累積結果會被鎖死在
 * 「這一批剛好有幾檔當下就超過門檻」，候選池繞完一輪也不會有多少標的
 * 留下來；分開之後，只要是有效計畫都會先留著，run() 檢查現價那一步才會
 * 真的照 MIN_SCORE 篩要不要繼續看。
 *
 * WORKER_SCAN_INTERVAL 可以是逗號分隔的多個週期（例如 "3m,15m,30m,1h"）：
 * 每個週期各自有自己的批次進度（rows/meta/cursor 三個 KV 值內部都是用
 * 「週期」當 key 的物件），每個 tick 只挑「一個」最久沒更新的週期真的
 * 重新掃描一批，其他到期的週期留給下一個 tick——這樣同一個 tick 的請求量
 * （固定是一批 WORKER_SCAN_BATCH_SIZE 檔）不會因為多加週期而變大，只是
 * 把原本大部分 tick 都空著沒用的時間拿來輪流服務其他週期；每個週期各自
 * 涵蓋一輪候選池的時間跟只有單一週期時一樣（≈ TOP/BATCH_SIZE ×
 * BATCH_INTERVAL_MIN），不會因為週期變多就變慢。
 */
async function getFreshMarket(env) {
  if (cfg(env, 'WORKER_SCAN_ENABLED') !== 'true') return getMarket(env);

  const providerIds = env.WORKER_SCAN_PROVIDERS ? env.WORKER_SCAN_PROVIDERS.split(',') : undefined;
  const top = Number(cfg(env, 'WORKER_SCAN_TOP'));
  const batchSize = Number(cfg(env, 'WORKER_SCAN_BATCH_SIZE'));
  const intervals = cfg(env, 'WORKER_SCAN_INTERVAL').split(',').map((s) => s.trim()).filter(Boolean);
  // 掃描階段刻意用很低的門檻（不是拿來決定要不要推播的 MIN_SCORE）：
  // 存起來的候選池要盡量完整，真正的評分門檻在 run() 檢查現價那一步才套用。
  const scanMinScore = Number(cfg(env, 'WORKER_SCAN_MIN_SCORE'));
  // Cloudflare 邊緣節點是共用 IP，同時發太多請求容易被交易所限流擋掉；
  // 用比 scripts/market-scan.mjs（有專屬 IP，預設 concurrency=8）低的並行數。
  const concurrency = Number(cfg(env, 'WORKER_SCAN_CONCURRENCY'));
  const symbols = smcSymbols(env);

  if (!env.SMC_KV) {
    // 沒有 KV 就沒辦法記住批次進度／累積結果，退化成每個週期都整批重掃
    // WORKER_SCAN_TOP 檔——請求量會隨週期數等比增加，沒設 KV 的話務必
    // 把 TOP 調小或只留一個週期。
    const results = [];
    for (const interval of intervals) {
      results.push(await scanMarket({ providerIds, top, detailTop: top, interval, minScore: scanMinScore, concurrency, symbols }));
    }
    return { ...results[0], rows: results.flatMap((r) => r.rows) };
  }

  const intervalMin = Number(cfg(env, 'WORKER_SCAN_BATCH_INTERVAL_MIN'));
  const metaRaw = await env.SMC_KV.get(WORKER_SCAN_META_KEY);
  const metaByInterval = parseScanMeta(metaRaw, intervals);

  // 找出「到期該重新掃描」的週期，優先處理最久沒更新的那個（沒 meta 的
  // 當成最久沒更新，第一次一定會被排到）——同一個 tick 只真的重新掃描
  // 一個週期，其他到期的留給下一個 tick，避免一次塞爆對外請求。
  const now = Date.now();
  const due = intervals
    .map((iv) => ({ iv, at: scanDueAt(metaByInterval[iv], iv, { intervalMin, batchSize, now }) }))
    .filter((d) => d.at != null)
    // 先處理「最早到期」的，同時到期（例如整點好幾個週期一起收盤）就先算短週期：
    // 短週期的計畫變得快，晚幾分鐘更新影響比較大
    .sort((a, b) => a.at - b.at || intervalToMs(a.iv) - intervalToMs(b.iv))
    .map((d) => d.iv);

  if (!due.length) {
    const rowsRaw = await env.SMC_KV.get(WORKER_SCAN_ROWS_KEY);
    return assembleMarket(metaByInterval, parseScanRows(rowsRaw, intervals));
  }

  const interval = due[0];
  const cursorRaw = await env.SMC_KV.get(WORKER_SCAN_CURSOR_KEY);
  const cursorByInterval = parseScanCursor(cursorRaw);
  const cursor = cursorByInterval[interval] || 0;
  const batch = await scanMarket({ providerIds, top, offset: cursor, batchSize, interval, minScore: scanMinScore, detailTop: batchSize, concurrency, symbols });

  const rowsRaw = await env.SMC_KV.get(WORKER_SCAN_ROWS_KEY);
  const rows = parseScanRows(rowsRaw, intervals);
  const qualified = new Map(batch.rows.map((r) => [r.symbol, r]));
  // 這一批考慮過但沒通過門檻的，要從累積結果裡刪掉——不然分數掉下去的
  // 標的會卡在舊資料裡，一直到下一輪才被清掉都不夠即時
  for (const symbol of batch.universeSymbols) {
    const key = scanRowKey(interval, symbol);
    if (qualified.has(symbol)) rows[key] = qualified.get(symbol);
    else delete rows[key];
  }

  metaByInterval[interval] = {
    provider: batch.provider,
    interval: batch.interval,
    htfInterval: batch.htfInterval,
    poolTotal: batch.poolTotal,
    lastBatchAt: batch.generatedAt,
    // 這一批的診斷資訊：跟 coveredSymbols 一起看，能分辨「候選池真的沒
    // 通過門檻的計畫」還是「資料源這批幾乎都要不到資料」（後者不會被
    // WORKER_SCAN_MIN_SCORE 篩掉，是完全不同的問題，之前只看 coveredSymbols
    // 沒辦法分辨）
    lastBatchScanned: batch.scanned,
    lastBatchSkippedLowVolatility: batch.skippedLowVolatility,
    lastBatchErrors: batch.errorCount,
    lastBatchQualified: batch.rows.length,
    lastBatchSampleError: batch.sampleError,
  };
  cursorByInterval[interval] = batch.poolTotal ? (cursor + batch.universe) % batch.poolTotal : 0;

  await Promise.all([
    env.SMC_KV.put(WORKER_SCAN_ROWS_KEY, JSON.stringify(rows)),
    env.SMC_KV.put(WORKER_SCAN_META_KEY, JSON.stringify(metaByInterval)),
    env.SMC_KV.put(WORKER_SCAN_CURSOR_KEY, JSON.stringify(cursorByInterval)),
  ]);

  // 選用：把這批更新後的累積結果（所有週期合併）順便寫回 data/market.json，
  // 讓 App 網站的全市場掃描頁面也能跟著即時更新。只在真的算出新一批時才寫
  // （不會每 2 分鐘都寫一次），沒設定 GITHUB_API_TOKEN 就完全不會呼叫。
  // 失敗不影響主流程——「這次比對現價、判斷有沒有進場」永遠比「有沒有寫成
  // GitHub」重要。
  await publishMarketToGitHub(env, Object.values(rows), metaByInterval[interval]).catch(() => {});

  return assembleMarket(metaByInterval, rows);
}

/**
 * 取得現價，優先用 Bybit（USDT 永續，跟自動下單實際下單的合約類別一致，
 * 觸發判斷才會跟真正成交的價格對得上）。Bybit 打不到才退到 Binance，
 * 兩者都失敗最後退到 OKX。三個都只用一次請求拿回全部需要的價格。
 */
async function getPrices(symbols) {
  try {
    const res = await fetch('https://api.bybit.com/v5/market/tickers?category=linear');
    if (res.ok) {
      const data = await res.json();
      if (data.retCode === 0 && Array.isArray(data.result?.list)) {
        const out = {};
        for (const r of data.result.list) out[r.symbol] = Number(r.lastPrice);
        return out;
      }
    }
  } catch {}
  try {
    const q = encodeURIComponent(JSON.stringify(symbols));
    const res = await fetch(`https://api.binance.com/api/v3/ticker/price?symbols=${q}`);
    if (res.ok) {
      const rows = await res.json();
      return Object.fromEntries(rows.map((r) => [r.symbol, Number(r.price)]));
    }
  } catch {}
  // 退路：OKX 一次回傳所有現貨報價
  const res = await fetch('https://www.okx.com/api/v5/market/tickers?instType=SPOT');
  if (!res.ok) throw new Error(`price feed HTTP ${res.status}`);
  const data = await res.json();
  const out = {};
  for (const r of data.data || []) {
    if (!r.instId.endsWith('-USDT')) continue;
    out[r.instId.replace('-', '')] = Number(r.last);
  }
  return out;
}

/* ---------------------------------------------------------------- Discord */

function fmt(v) {
  const a = Math.abs(v);
  const d = a >= 10000 ? 1 : a >= 100 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 5 : 7;
  return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** 轉成台灣時間（UTC+8）的「MM-DD HH:mm」；使用者看 App 跟 Discord 都是台灣時間 */
function twTime(t) {
  const ms = typeof t === 'number' ? t : new Date(t).getTime();
  if (!isFinite(ms)) return '—';
  return new Date(ms + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
}

const PROVIDER_NAME = { bybit: 'Bybit', binance: 'Binance', okx: 'OKX' };

/**
 * 「去 App 對照」要用的資訊：哪個週期、哪個資料源、高週期看哪個、用到哪一根
 * 收盤的 K 棒。App 圖表的算法跟 Worker 一樣（只看已收盤 K 棒、同一個高週期），
 * 但只要週期或資料源切錯，或 App 上已經又多收了幾根 K 棒，看到的計畫就會不同。
 */
function compareText(r, market) {
  const closeAt = r.updatedAt != null ? r.updatedAt + intervalToMs(r.interval) : null;
  const analyzedAt = r.scannedAt ?? market.generatedAt;
  return [
    `週期 **${r.interval}**　資料源 **${PROVIDER_NAME[r.provider] ?? r.provider ?? '—'}**${r.htfInterval ? `　高週期 ${r.htfInterval}` : ''}`,
    `分析於 ${twTime(analyzedAt)}（台灣時間），用到 ${closeAt != null ? twTime(closeAt) : '—'} 收盤的 K 棒`,
    'App 要切到同一個週期和資料源；之後又收了新 K 棒，計畫可能已經變了',
    `[在 TradingView 開啟 ${r.symbol}.P ${r.interval}](${tradingViewUrl(r.symbol, r.interval)})（掛上「SMC 計畫」指標就會看到同一套計畫）`,
  ].join('\n');
}

/** TradingView 的週期代號：分鐘數字、D、W */
const TV_INTERVAL = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240', '6h': '360', '12h': '720', '1d': 'D', '1w': 'W' };

/** 直接開 Bybit 永續（跟系統的 K 線、實際下單的合約一樣）、對應週期的 TradingView 圖 */
function tradingViewUrl(symbol, interval) {
  return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(`BYBIT:${symbol}.P`)}&interval=${TV_INTERVAL[interval] ?? '60'}`;
}

function buildEmbed({ row: r, price, gate }, market, autoTrade, mode = null, env = {}, others = []) {
  const base = r.symbol.replace(/USDT$/, '');
  const long = r.dir === 'long';
  const tps = (r.targets || []).map((t) => `**${t.name}** ${fmt(t.price)} · ${t.rr.toFixed(2)}R`).join('\n');
  const tfs = [r.interval, ...others.map((o) => o.row.interval)].join('＋');
  return {
    username: 'SMC 即時守門員',
    embeds: [{
      title: `⚡ ${base}/USDT 【${tfs}】價格到了　${long ? '🟢 做多' : '🔴 做空'} · ${r.grade} 級`,
      color: long ? 0x26a69a : 0xef5350,
      description:
        `等待中的計畫，價格剛剛回到進場區。\n` +
        `**現價 ${fmt(price)}**　進場區 ${fmt(r.entry)}　(${r.poiType})`,
      fields: [
        { name: '進場', value: fmt(r.entry), inline: true },
        { name: '停損', value: `${fmt(r.stop)}　(${r.riskPct?.toFixed?.(2) ?? '—'}%)`, inline: true },
        { name: '風報比', value: `${r.rr.toFixed(2)}R`, inline: true },
        { name: '目標', value: tps || '—' },
        { name: '評分', value: `${r.score}/100（匯流 ${r.checksPassed}/${r.checksTotal}）`, inline: true },
        { name: '區間位置', value: r.pd ? `${r.pd.zone} ${r.pd.pct?.toFixed?.(0) ?? ''}%` : '—', inline: true },
        ...(gate ? [{ name: '🧭 週期統整（上面兩層同向才推）', value: `${gate.lines.join('\n')}${gate.unknown ? '\n⚠️ 上一層讀不到資料，這則沒過濾' : ''}` }] : []),
        ...(others.length ? [{ name: '同時到價的其他週期', value: others.map((o) => `**${o.row.interval}** 進 ${fmt(o.row.entry)}・損 ${fmt(o.row.stop)}・${o.row.grade} 級 ${o.row.score} 分`).join('\n') }] : []),
        ...propField(propSizing(env, r.entry, r.stop)),
        { name: '📱 去 App 對照', value: compareText(r, market) },
        ...(autoTrade ? [{ name: `🤖 自動下單（${modeLabel(mode)}）`, value: autoTradeText(autoTrade) }] : []),
      ],
      footer: { text: `${r.interval} 計畫 · 分析於 ${twTime(r.scannedAt ?? market.generatedAt)} 台灣時間 · 僅供研究，非投資建議` },
      timestamp: new Date().toISOString(),
    }],
  };
}

function autoTradeText(t) {
  if (t.skipped === 'no-keys') return '⏭️ 尚未設定 EXECUTOR_URL／EXECUTOR_HMAC_SECRET，已略過';
  if (t.skipped === 'smc-off') return '⏭️ SMC 自動下單已關閉（SMC_AUTO_TRADE_ENABLED），只通知不下單';
  if (t.skipped === 'direction') return '⏭️ 這個方向目前不自動下單（AUTO_TRADE_DIRECTIONS），只通知不下單';
  if (t.skipped === 'btc-uptrend') return t.unknown
    ? `⏭️ 讀不到 BTC 走勢，無法確認不是漲勢，空單先不下（AUTO_TRADE_BTC_TREND_EMA）`
    : `⏭️ BTC 同週期收盤在 EMA${t.btcEma} 之上（漲勢），空單只通知不下單（AUTO_TRADE_BTC_TREND_EMA）`;
  if (t.skipped === 'near-target') return `⏭️ 第一個止盈只有 ${Number.isFinite(t.tp1R) ? t.tp1R.toFixed(2) : '—'}R（下限 ${t.minTp1R}R，AUTO_TRADE_MIN_TP1_RR），目標太近，只通知不下單`;
  if (t.skipped === 'too-small') return `⏭️ 倉位太小：可用保證金不夠，這筆只能開到該有大小的 ${t.sizePct.toFixed(0)}%（低於 ${t.minSizePct}%，AUTO_TRADE_MIN_SIZE_PCT），不硬開`;
  if (t.skipped === 'tight-stop') return `⏭️ 停損距離只有 ${t.stopPct.toFixed(2)}%（下限 ${t.minStopPct}%，AUTO_TRADE_MIN_STOP_PCT），手續費會吃掉大半獲利，只通知不下單`;
  if (t.skipped === 'open-risk') return `⏭️ 持倉總風險已達 ${t.openRiskPct.toFixed(1)}%（上限 ${t.maxOpenRiskPct}%，AUTO_TRADE_MAX_OPEN_RISK_PCT），這筆只通知不下單`;
  if (t.skipped === 'poi') return `⏭️ ${t.poiType} 類型的進場區目前不自動下單（AUTO_TRADE_EXCLUDE_POI），只通知不下單`;
  if (t.skipped === 'has-position') return `⏭️ 這個幣已經有${STRATEGY_LABEL[String(t.existing).split(':')[0]] ?? '反方向的'}部位，避免互相平倉或加碼，只通知不下單`;
  if (t.error) return `❌ ${t.error}`;
  // 進場前雖然已經驗證過每一段出場單的數量都掛得上，但實際掛單當下還是
  // 可能因為限流／網路暫時失敗（跟數量大小無關）。這種情況停損已經生效，
  // 缺的只是出場計畫，updateTrailingStops() 之後每次執行都會自動重試補掛
  // ——這裡先在通知裡示警，讓人不用等下一次才發現這筆還沒補齊。
  const failedLegs = (t.ladder || []).filter((l) => l.error);
  const warn = failedLegs.length
    ? `\n⚠️ ${failedLegs.length} 段出場單掛不上（${failedLegs.map((l) => l.name).join('、')}），停損已生效，之後每次執行會自動重試補掛`
    : '';
  return `✅ 已送出市價單 · 數量 ${t.qty} · ${t.leverage}x 槓桿 · 這筆最多虧 ${fmt(t.riskAmount)} USDT${warn}`;
}

async function postDiscord(env, payload, tries = 0) {
  // 安靜模式（worker/notify.js）：只放行兩天報告和緊急警報；重試時已經過濾過
  if (tries === 0) {
    const g = notifyGate(env, payload);
    if (!g.send) { discordLog(env, payload, 'muted'); return; }
    payload = g.payload;
  }
  if (!env.DISCORD_WEBHOOK_URL) { discordLog(env, payload, 'no-webhook'); throw new Error('缺少 DISCORD_WEBHOOK_URL'); }
  let res;
  try {
    res = await fetch(env.DISCORD_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  } catch (e) { discordLog(env, payload, 'fetch:' + e.message); throw e; }
  if (res.status === 429 && tries < 5) {
    const body = await res.json().catch(() => ({}));
    discordLog(env, payload, `429 retry_after=${body.retry_after}${body.global ? ' global' : ''}`);
    await new Promise((r) => setTimeout(r, Math.min(30000, Math.ceil((body.retry_after ?? 1) * 1000))));
    return postDiscord(env, payload, tries + 1);
  }
  if (!res.ok && res.status !== 204) {
    const t = await res.text().catch(() => '');
    discordLog(env, payload, `${res.status} ${t.slice(0, 160)}`);
    throw new Error(`Discord ${res.status}`);
  }
  discordLog(env, payload, 'ok');
}
/** 最近的 Discord 推播結果（查「為什麼 Discord 沒收到」用）：記在記憶體，run() 結束時寫進 KV discord:log */
const DLOG = [];
function discordLog(env, payload, result) {
  const text = payload?.content || payload?.embeds?.[0]?.title || '';
  DLOG.push({ at: Date.now(), result, text: String(text).slice(0, 60) });
  if (DLOG.length > 60) DLOG.splice(0, DLOG.length - 60);
}
async function flushDiscordLog(env) {
  if (!env.SMC_KV || !DLOG.length) return;
  let old = [];
  try { old = JSON.parse((await env.SMC_KV.get('discord:log')) || '[]'); } catch { old = []; }
  const merged = [...DLOG.splice(0), ...old].sort((a, b) => b.at - a.at).slice(0, 80);
  await env.SMC_KV.put('discord:log', JSON.stringify(merged), { expirationTtl: 3 * 86400 });
}


/* ------------------------------------------------------- 教練提醒（看盤教室同一套規則） */

const COACH_STEP = ['掃流動性', '結構轉向', 'POI', '回踩 POI', '計畫'];
const COACH_RECENT_KEY = 'coach:recent';
const COACH_RECENT_MAX = 80;

/** 每個週期有新 K 棒收盤時，對 SMC_SYMBOLS × SMC_PUSH_INTERVALS 跑一次教練劇本；劇本「成形」（掃蕩＋轉向）跟「到位」（回踩 POI）各推一次 */
async function runCoach(env, { dry = false } = {}) {
  if (cfg(env, 'SMC_PUSH_MODE') !== 'coach') return null;
  const coachSyms = await coachCoins(env, { base: smcSymbols(env), topN: Number(cfg(env, 'COACH_TOP')), viaExecutor: coachUniverse(env) }).then((x) => x.coins).catch(() => smcSymbols(env));
  // 超級趨勢「等教練找進場點」的幣也要掃（只拿來幫超級趨勢進場，不推播、不給教練自動下單）
  const waitSyms = (await trendWaitingSyms(env).catch(() => [])).filter((x) => !coachSyms.includes(x));
  const symbols = [...coachSyms, ...waitSyms];
  const ivs = String(cfg(env, 'SMC_PUSH_INTERVALS')).split(',').map((x) => x.trim()).filter(Boolean);
  const intervals = ivs.length ? ivs : ['15m', '30m', '1h'];
  if (!symbols.length) return { skipped: 'no-symbols' };
  const now = Date.now(), jobs = [];
  for (const iv of intervals) {
    const ms = intervalToMs(iv), lastOpen = Math.floor(now / ms) * ms - ms;
    for (const sym of symbols) {
      const k = `coachbar:${sym}:${iv}`;
      if (env.SMC_KV && (await env.SMC_KV.get(k)) === String(lastOpen)) continue;
      jobs.push({ sym, iv, ms, lastOpen, k });
    }
  }
  const batch = jobs.slice(0, Number(cfg(env, 'COACH_BATCH')));
  const biasCache = new Map(), alerts = [], errors = [];
  const biasTf = cfg(env, 'COACH_BIAS_TF'), bars = Number(cfg(env, 'COACH_BARS'));
  const live = batch.length ? await loadCoachLive(env) : null; // 教練即時戰績（App 的「戰績」分頁）
  const autoCandidates = []; // 教練自動下單的候選（runCoachAuto 決定要不要下）
  const closedOnly = (list, ms) => list.filter((c) => c.time + ms <= now).map((c) => ({ t: c.time / 1000, o: +c.open, h: +c.high, l: +c.low, c: +c.close }));
  // BTC 4h 方向（給教練自動下單判斷「穩的單」用：順 4h＋跟 BTC 同方向，Demo 加碼）
  const btcTrend = batch.length ? await fetchKlinesAny(env, 'BTCUSDT', biasTf, 300).then((list) => { const H = closedOnly(list, intervalToMs(biasTf)); return coachStructure(H, 3, coachAtr(H)).trend[H.length - 1] || 0; }).catch(() => 0) : 0;
  await mapLimit(batch, 5, async (job) => {
    try {
      if (!biasCache.has(job.sym)) {
        biasCache.set(job.sym, fetchKlinesAny(env, job.sym, biasTf, 300).then((list) => {
          const H = closedOnly(list, intervalToMs(biasTf));
          const tr = coachStructure(H, 3, coachAtr(H)).trend;
          return tr[H.length - 1] || 0;
        }));
      }
      const [list, bias] = await Promise.all([fetchKlinesAny(env, job.sym, job.iv, bars + 1), biasCache.get(job.sym)]);
      const W = closedOnly(list, job.ms).slice(-bars);
      if (W.length < 120) throw new Error('K 棒不夠');
      const A = coachAnalyze(W, 4, 2), st = coachState(W, A, bias);
      if (live && !waitSyms.includes(job.sym)) trackCoachLive(live, job, W, A, st, biasTf);
      for (const side of ['L', 'S']) {
        const r0 = st[side];
        if (r0.stage >= 4 && r0.sweep) {
          const sess = sessionOf(W[r0.sweep.u].t * 1000);
          const c = autoCandidate({ job, side, r: r0, f: coachFollow(W, A, r0), W, sessKz: !!sess && sess.id !== 'asia', atr: A.atr[W.length - 1], btc: btcTrend });
          if (c) autoCandidates.push(c);
        }
      }
      for (const side of ['L', 'S']) {
        const r = st[side];
        if (!r.sweep || r.stage < 2 || waitSyms.includes(job.sym)) continue;
        if (cfg(env, 'COACH_ONLY_ALIGNED') === 'true' && r.bias !== 2) continue;
        // 跟 App 一樣看劇本後續：已經到目標／停損／錯過的不推；回踩後已經跑掉或靠近停損的，不推「到位」
        const f = coachFollow(W, A, r);
        if (COACH_ENDED.includes(f.status)) continue;
        if (r.stage >= 4 && f.status !== 'near') continue;
        const event = r.stage >= 4 ? 'ready' : 'formed';
        const key = `coach:${job.sym}:${job.iv}:${side}:${W[r.sweep.u].t}:${event}`;
        if (env.SMC_KV && await env.SMC_KV.get(key)) continue;
        alerts.push({ sym: job.sym, iv: job.iv, r, f, event, key, W, biasTf });
      }
      if (env.SMC_KV && !dry) await env.SMC_KV.put(job.k, String(job.lastOpen), { expirationTtl: 3 * 86400 });
    } catch (e) { errors.push(`${job.sym} ${job.iv}：${e.message}`); }
  });
  if (live && !dry) await saveCoachLive(env, live).catch((e) => errors.push('戰績寫入失敗：' + e.message));
  const sent = [], records = [];
  for (const a of alerts) {
    if (!dry) {
      await postDiscord(env, { embeds: [buildCoachEmbed(a, env)] });
      if (env.SMC_KV) await env.SMC_KV.put(a.key, String(Date.now()), { expirationTtl: Number(cfg(env, 'COACH_TTL_SEC')) });
      records.push(coachRecord(a));
    }
    sent.push(`${a.sym} ${a.iv} ${a.r.d > 0 ? '多' : '空'} ${a.event === 'ready' ? '到位' : '成形'}`);
  }
  // 推了「到位」的劇本：之後每分鐘即時追蹤（到目標／打停損／跑掉／回到進場點），不用等下一根收盤（worker/coach-live5.js）
  const ready = dry ? [] : alerts.filter((a) => a.event === 'ready' && a.f && a.f.plan).map((a) => ({ id: a.key, sym: a.sym, iv: a.iv, ms: intervalToMs(a.iv), side: a.r.d > 0 ? 'L' : 'S', en: a.f.plan.en, sl: a.f.plan.sl, tp: a.f.plan.tp, rr: Math.round(a.f.plan.rr * 10) / 10 }));
  if (ready.length) await addReady(env, ready).catch((e) => errors.push('即時追蹤寫入失敗：' + e.message));
  if (records.length && env.SMC_KV) {
    let list = [];
    try { list = JSON.parse((await env.SMC_KV.get(COACH_RECENT_KEY)) || '[]'); } catch { list = []; }
    await env.SMC_KV.put(COACH_RECENT_KEY, JSON.stringify([...records, ...list].slice(0, COACH_RECENT_MAX)));
  }
  return { analyzed: batch.length, pending: jobs.length - batch.length, sent, errors, autoCandidates, coachSyms };
}

const COACH_ENDED = ['tp', 'sl', 'missed', 'stale', 'fail'];
const LIGHT_CRON = '1-59/2 * * * *';
/** 教練名單的 Bybit 成交額排名：Worker 連不到 Bybit，請 Executor 代拿 */
const coachUniverse = (env) => (env.EXECUTOR_URL && env.EXECUTOR_HMAC_SECRET ? () => executorCall(env, 'GET', '/coach/universe') : null);

/** 給 App 看的精簡紀錄（不含進場價） */
function coachRecord({ sym, iv, r, f, event, W, biasTf }) {
  const t = (i) => (i == null ? null : W[i].t * 1000);
  return {
    at: Date.now(), sym, iv, side: r.d > 0 ? 'L' : 'S', event, stage: r.stage, bias: r.bias, biasTf,
    sweep: { p: r.sweep.p, at: t(r.sweep.u) },
    shift: r.ev ? { p: r.ev.p, t: r.ev.t, at: t(r.ev.i) } : null,
    poi: r.poi ? { kind: r.poi.kind, top: r.poi.top, bot: r.poi.bot } : null,
    retestAt: t(r.rt), rr: f && f.plan ? Math.round(f.plan.rr * 10) / 10 : r.plan ? Math.round(r.plan.rr * 10) / 10 : null,
  };
}

function buildCoachEmbed({ sym, iv, r, f, event, W, biasTf }, env = {}) {
  const pl = f && f.plan ? f.plan : r.plan; // 計畫固定在回踩那根（跟 App 一樣），不會跟著之後的新高新低變
  const long = r.d > 0, side = long ? '多單' : '空單', W2 = (a, b) => (long ? a : b);
  const done = r.stage;
  const lines = [
    `✅ 1. 掃流動性：影線刺破 ${fmt(r.sweep.p)} ${W2('下方的多單止損（SSL）', '上方的空單止損（BSL）')}後收回（${twTime(W[r.sweep.u].t * 1000)}）`,
    `✅ 2. 結構轉向：收盤${W2('突破', '跌破')} ${fmt(r.ev.p)}，${r.ev.t} 成立`,
    r.poi ? `✅ 3. POI：轉向那段留下${W2('多方', '空方')} ${r.poi.kind} ${fmt(r.poi.bot)} – ${fmt(r.poi.top)}` : '⬜ 3. POI：這次轉向沒留下乾淨的 FVG／OB，等下一段位移',
    r.rt != null ? `✅ 4. 回踩 POI：價格已經回到這個區域（${twTime(W[r.rt].t * 1000)}）` : `⬜ 4. 回踩 POI：等價格回到${r.poi ? ` ${fmt(W2(r.poi.top, r.poi.bot))} 附近` : ' POI'}，不要追價`,
    pl && r.rt != null ? `⬜ 5. 計畫：你自己決定要不要進。照教練的算法盈虧比約 ${pl.rr.toFixed(1)}R（停損放掃出來的${W2('低', '高')}點外、目標放對面流動性）${pl.rr < 2 ? '，不到 2R 寧可不做' : ''}`
      : pl ? `⬜ 5. 計畫：可以先在 POI 邊緣掛限價單等回踩，預計盈虧比約 ${pl.rr.toFixed(1)}R${pl.rr < 2 ? '（不到 2R 寧可不做）' : ''}；價格沒回踩就先走到目標，這單就算錯過` : '⬜ 5. 計畫：回踩到了再評估止損和目標',
  ];
  const ago = r.rt != null ? W.length - 1 - r.rt : 0;
  const now = f && f.cur != null ? `現在離進場點 ${f.cur >= 0 ? '+' : ''}${f.cur.toFixed(1)}R，還來得及${ago ? `（回踩是 ${ago} 根前）` : ''}` : '';
  const next = r.stage >= 4 ? `劇本到位：${now || '看小週期反應'}，自己決定要不要進場` : `下一步：${COACH_STEP[done]}`;
  return {
    title: `🧭 教練提醒｜${sym} ${iv} ${side}劇本 ${done}/5${event === 'ready' ? '（到位）' : '（成形）'}`,
    url: tradingViewUrl(sym, iv),
    color: long ? 0x2cd3a3 : 0xff6e6e,
    description: [...lines, '', `**${next}**`, (r.bias === 2 ? `大週期 ${biasTf} 跟這個方向同向（順勢）` : r.bias === 1 ? `大週期 ${biasTf} 方向未定` : `⚠️ 大週期 ${biasTf} 方向相反（逆勢，倉位要小）`)].join('\n'),
    footer: { text: '教練提醒只說劇本走到哪一步，不是進場訊號、不會自動下單。回測 150 天：教練劇本＋大週期同向平均每筆約 -0.05R，沒有穩定優勢。' },
    timestamp: new Date().toISOString(),
  };
}

/* -------------------------------------------------------------- 自動下單（Demo） */

async function isAutoTradeEnabled(env) {
  if (!env.SMC_KV) return false;
  return (await env.SMC_KV.get('auto-trade:enabled')) === 'true';
}

/**
 * Executor 現在接的是真錢還是 Demo（看 GET /health 的 liveTrading；那個開關只能在 Executor 的環境變數改）。
 * 通知標題、部位紀錄都照這個標，查不到回 null。同一個 isolate 裡 5 分鐘內重用結果。
 */
const modeCache = new Map();
async function executorMode(env) {
  if (env.EXECUTOR_ACCOUNT === 'live') return 'live';
  if (!env.EXECUTOR_URL) return null;
  const hit = modeCache.get(env.EXECUTOR_URL);
  if (hit && Date.now() - hit.at < 300_000) return hit.mode;
  let mode = null;
  try {
    const res = await fetch(env.EXECUTOR_URL.replace(/\/$/, '') + '/health');
    const h = res.ok ? await res.json() : null;
    if (typeof h?.liveTrading === 'boolean') mode = h.liveTrading ? 'live' : 'demo';
  } catch { /* 查不到就當不知道 */ }
  if (mode) modeCache.set(env.EXECUTOR_URL, { mode, at: Date.now() });
  return mode;
}
/**
 * 真錢副本（2026-12-05 使用者要的：Demo 整套搬到真錢、每單 3%、Demo 照跑當對照組）。
 * 回傳一份「改接真錢帳戶」的 env：Executor 請求帶 live 標頭，KV 的部位／去重紀錄全部加 live: 前綴，
 * 所以真錢的張數上限、追蹤停損、大方向平倉都跟 Demo 分開算，同一套程式跑兩次。LIVE_MIRROR_ENABLED 不是 true 回 null。
 */
function liveMirrorEnv(env) {
  if (env.EXECUTOR_ACCOUNT === 'live') return null; // 已經是真錢 env（重掃用），不要再套一層
  if (cfg(env, 'LIVE_MIRROR_ENABLED') !== 'true' || !env.SMC_KV || !env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) return null;
  const risk = String(cfg(env, 'LIVE_MIRROR_RISK_PCT') ?? '').trim();
  return { ...env, EXECUTOR_ACCOUNT: 'live', SMC_KV: prefixedKv(env.SMC_KV, 'live:'), ...(risk ? { BREAKOUT_RISK_PCT: risk } : {}) };
}

const modeLabel = (mode) => (mode === 'live' ? '💰真錢' : mode === 'demo' ? 'Demo' : '帳戶模式未知');

/** HMAC-SHA256，跟 executor/src/hmac.js 用同一套規則：HMAC(secret, timestamp字串 + rawBody字串) */
async function executorHmac(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 呼叫獨立部署的 Bybit Executor（executor/ 資料夾）——Worker 自己已經不
 * 能直接打 Bybit（美國 IP 地理封鎖，見檔案開頭說明），所有需要 Bybit
 * API 的操作都改成呼叫這個服務。每個請求都用 EXECUTOR_HMAC_SECRET 簽章
 * （timestamp + body），Executor 那邊會驗證簽章跟 timestamp 新鮮度（防
 * 重放）。沒設定 EXECUTOR_URL／EXECUTOR_HMAC_SECRET 就直接丟例外，呼叫
 * 端跟原本 bybitCall 沒有金鑰時一樣，自己決定要不要接住。
 */
async function executorCall(env, method, path, { query, body } = {}) {
  if (!env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) throw new Error('尚未設定 EXECUTOR_URL／EXECUTOR_HMAC_SECRET');
  let url = env.EXECUTOR_URL.replace(/\/$/, '') + path;
  if (query) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    if (qs) url += `?${qs}`;
  }
  const raw = body !== undefined ? JSON.stringify(body) : '';
  const ts = String(Date.now());
  // 真錢副本：多帶帳戶標頭，簽章內容前面加 "live|"（跟 executor/src/account.js 的 signPayload 一樣）
  const live = env.EXECUTOR_ACCOUNT === 'live';
  const sig = await executorHmac(env.EXECUTOR_HMAC_SECRET, ts + (live ? 'live|' : '') + raw);
  const res = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-executor-timestamp': ts,
      'x-executor-signature': sig,
      ...(live ? { 'x-executor-account': 'live' } : {}),
    },
    body: method === 'GET' ? undefined : raw,
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`Executor HTTP ${res.status}${bodyText ? `：${bodyText.slice(0, 300)}` : ''}`);
  }
  return res.json();
}

function decimalsOf(step) {
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  return s.includes('.') ? s.split('.')[1].length : 0;
}

/** 依步進值無條件捨去，寧可數量少一點也不要超出可用餘額被退單 */
function roundStep(value, step) {
  if (!(step > 0)) return value;
  return Number((Math.floor(value / step) * step).toFixed(decimalsOf(step)));
}

function roundTick(value, tick) {
  if (!(tick > 0)) return value;
  return Number((Math.round(value / tick) * tick).toFixed(decimalsOf(tick)));
}

/**
 * 把 buildLadder() 算出來的階梯（保本鏢 + 原本目標）轉成「每一段各自的
 * 絕對出場比例」。buildLadder 是給回測用的循序模擬器寫的，最後一段的
 * fraction 故意是 0（代表「不管剩多少，全部出清」），但這裡是要一次把
 * 所有分批單都掛成真實的限價單（互相獨立、平行存在），所以要把最後一段
 * 換成「扣掉前面幾段之後真正剩下的比例」，掛單的量才會真的加起來等於 1。
 */
function ladderWithAbsoluteFractions(ladder) {
  const legs = ladder.map((t) => ({ ...t }));
  const last = legs[legs.length - 1];
  if (last && !last.scalp) {
    const sumOthers = legs.slice(0, -1).reduce((s, t) => s + (t.fraction || 0), 0);
    last.fraction = Math.max(0, 1 - sumOthers);
  }
  return legs;
}

/**
 * 用 Demo 帳戶目前的可用餘額 × 風險 % 算出下單數量，送出市價進場單並帶
 * 停損；出場則套用 README「部位管理」那組驗證過的規則（src/smc/manage.js）
 * ——保本鏢跟原本的目標價都在這裡就掛成真的 reduce-only 限價單，停損的
 * 移動（成本價／追蹤）交給 updateTrailingStops() 每次執行時輪詢處理。
 * 任何一步失敗都回傳 { error }——「有訊號要通知」永遠比「這筆有沒有下成」
 * 重要，所以呼叫端不會因為這裡失敗就不推播 Discord。
 *
 * 風險計算／槓桿／保證金上限／分批出場階梯全部還是在這裡算（完全沒變，
 * 沿用 src/smc/manage.js 的規則）——只有「實際呼叫 Bybit」的部分改成
 * 透過 Executor（executorCall），因為 Worker 自己已經不能直接打 Bybit。
 */
async function autoTradeOrder(env, hit) {
  if (!env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) return { skipped: 'no-keys' };
  if (cfg(env, 'SMC_AUTO_TRADE_ENABLED') !== 'true') return { skipped: 'smc-off' };
  const r = hit.row;
  if (!allowedDirections(env).includes(r.dir)) return { skipped: 'direction' };
  if (excludedPoiTypes(env).includes(String(r.poiType).toLowerCase())) return { skipped: 'poi', poiType: r.poiType };
  const tp1R = Number(r.targets?.[0]?.rr);
  const minTp1R = Number(cfg(env, 'AUTO_TRADE_MIN_TP1_RR'));
  if (minTp1R > 0 && !(tp1R >= minTp1R)) return { skipped: 'near-target', tp1R, minTp1R };
  const stopPct = (Math.abs(r.entry - r.stop) / r.entry) * 100;
  const minStopPct = Number(cfg(env, 'AUTO_TRADE_MIN_STOP_PCT'));
  if (stopPct < minStopPct) return { skipped: 'tight-stop', stopPct, minStopPct };
  // Bybit 單向持倉：同一個幣反方向下單會直接減倉／平掉原本的部位；突破單有自己的出場規則，也不能被加碼
  const existing = (await trackedPositions(env)).find((p) => p.symbol === r.symbol);
  if (existing && (ALT_STRATEGIES.includes(existing.strategy) || existing.dir !== r.dir)) {
    return { skipped: 'has-position', existing: `${existing.strategy ?? 'smc'}:${existing.dir}` };
  }
  const btcEma = Number(cfg(env, 'AUTO_TRADE_BTC_TREND_EMA'));
  if (r.dir === 'short' && btcEma > 0) {
    const up = await btcAboveEma(r.interval, btcEma);
    if (up !== false) return { skipped: 'btc-uptrend', unknown: up == null, btcEma };
  }
  try {
    const [wallet, instrument] = await Promise.all([
      executorCall(env, 'GET', '/balance'),
      executorCall(env, 'GET', '/instrument', { query: { symbol: r.symbol } }),
    ]);
    if (wallet.error) return { error: `查餘額失敗：${wallet.error}` };
    if (instrument.error) return { error: `查合約資訊失敗：${instrument.error}` };
    // Bybit 統一帳戶設成「逐倉」時，帳戶層級的 totalAvailableBalance 會回空字串（→ 0），
    // 真錢帳戶就是這樣（2026-09-28 /auto-trade/status 看到可用 0、總額 939）；這時改用帳戶總額
    const available = Number(wallet.totalAvailableBalance ?? 0);
    const accountSize = available > 0 ? available : Number(wallet.totalWalletBalance ?? 0);
    const { qtyStep, minQty, tickSize, maxLeverage } = instrument;

    const perUnit = Math.abs(r.entry - r.stop);
    if (!(perUnit > 0) || !(accountSize > 0)) return { error: '風險參數不完整（帳戶餘額或停損距離為 0）' };

    const riskPct = Number(cfg(env, 'AUTO_TRADE_RISK_PCT'));
    const riskAmount = (accountSize * riskPct) / 100;
    let qty = roundStep(riskAmount / perUnit, qtyStep);
    if (qty < minQty) return { error: `算出數量 ${qty} 小於最小下單量 ${minQty}，可調高 AUTO_TRADE_RISK_PCT` };

    // 風險金額（riskAmount）只保證「停損打到時最多虧多少」，沒限制「這一筆
    // 要佔用多少保證金」——停損距離抓得很近時（例如 30m 週期常見的緊停損），
    // 同樣的風險金額會除出很大的數量，算出來的保證金可能佔掉帳戶可用餘額
    // 的絕大部分甚至全部，變成一張單就把其他訊號的下單空間吃光（實測出現
    // 過 Discord 跳「[110007] ab not enough for new order」）。這裡限制
    // 單筆最多佔用帳戶可用餘額的 AUTO_TRADE_MAX_MARGIN_PCT：先試著拉高槓桿
    // （不超過合約本身上限）省保證金，還是不夠才縮小數量——縮小數量代表
    // 這筆萬一真的停損出場，實際虧損會比 riskPct 設定的更小，方向保守，
    // 不會讓風險變大，只是換成用更少的資金去換一樣的停損距離。
    let leverage = Math.min(leverageForScore(env, r.score), maxLeverage);
    const maxMarginPct = Number(cfg(env, 'AUTO_TRADE_MAX_MARGIN_PCT'));
    const maxMargin = accountSize * (maxMarginPct / 100);
    if (maxMargin > 0) {
      let margin = (qty * r.entry) / leverage;
      if (margin > maxMargin) {
        leverage = Math.min(maxLeverage, Math.max(leverage, Math.ceil((qty * r.entry) / maxMargin)));
        margin = (qty * r.entry) / leverage;
        if (margin > maxMargin) qty = roundStep((maxMargin * leverage) / r.entry, qtyStep);
      }
    }
    if (qty < minQty) return { error: `算出數量 ${qty} 小於最小下單量 ${minQty}（保證金上限 ${maxMarginPct}% 限制），可調高 AUTO_TRADE_MAX_MARGIN_PCT` };

    // 數量是用「可用餘額」算的，其他部位佔掉保證金之後可用餘額會變很少，
    // 再加上保證金上限縮量，新單可能只剩原本該有的一小部分——這種單賺了
    // 也沒意義、還是一樣吃手續費。跟「用帳戶總額算出來該有的風險」比，
    // 不到 AUTO_TRADE_MIN_SIZE_PCT 就不開。
    const minSizePct = Number(cfg(env, 'AUTO_TRADE_MIN_SIZE_PCT'));
    if (minSizePct > 0) {
      const plannedRisk = (Number(wallet.totalWalletBalance ?? accountSize) * riskPct) / 100;
      const sizePct = ((qty * perUnit) / plannedRisk) * 100;
      if (sizePct < minSizePct) return { skipped: 'too-small', sizePct, minSizePct };
    }

    // 加密貨幣大多同漲同跌，多筆同方向部位等於同一個賭注；所有追蹤中部位
    // 「停損打到還會虧多少」加上這筆，超過上限就只通知不下單。已經搬到
    // 成本價以上的部位剩餘風險是 0，不佔額度。
    const maxOpenRiskPct = Number(cfg(env, 'AUTO_TRADE_MAX_OPEN_RISK_PCT'));
    if (maxOpenRiskPct > 0) {
      const equity = Number(wallet.totalWalletBalance ?? accountSize);
      const openRiskPct = (openRiskAmount(await trackedPositions(env)) / equity) * 100;
      if (openRiskPct + ((qty * perUnit) / equity) * 100 > maxOpenRiskPct) {
        return { skipped: 'open-risk', openRiskPct, maxOpenRiskPct };
      }
    }

    // 倉位大小要先確認「分批出場的階梯每一段都掛得了單」才進場——先算好
    // 這筆會用到的階梯，任何一段的數量四捨五入後低於最小下單量，就整筆
    // 跳過，不要開倉。以前的行為是先開倉，掛腿單時個別跳過太小的那一段
    // （甚至可能全部段都太小、整筆變成完全沒有止盈的裸部位），跟「進場了
    // 就該有完整的出場計畫」的預期不符，乾脆一開始就不要進這種倉位大小。
    const ladder = ladderWithAbsoluteFractions(buildLadder(r.entry, r.stop, r.targets, DEFAULT_MANAGEMENT));
    const legQtys = ladder.map((leg) => roundStep(qty * (leg.fraction || 0), qtyStep));
    const tooSmallLeg = legQtys.findIndex((legQty) => !(legQty >= minQty));
    if (tooSmallLeg >= 0) {
      return {
        error: `倉位太小（數量 ${qty}），分批出場階梯的「${ladder[tooSmallLeg].name}」那一段只有 ${legQtys[tooSmallLeg]}，低於最小下單量 ${minQty}，跳過這筆進場`,
      };
    }

    // signal_id 刻意用「幣種＋方向＋週期＋進場價」組成、不帶時間戳，確保
    // 同一個進場區永遠對應同一個 signal_id——如果這次呼叫 Executor 的
    // 請求逾時、Worker 這邊沒能寫進 KV 去重紀錄，下一次 tick 重新觸發
    // 同一個進場區時會算出一模一樣的 signal_id，Executor 的冪等機制會
    // 直接擋下重複下單，不會因為 Worker 這邊短暫失憶就真的開兩筆倉位。
    const signalId = `${r.symbol}:${r.dir}:${r.interval}:${r.entry}`;

    // 進場單、停損、分批出場階梯一次送給 Executor 執行——策略判斷（要不要
    // 進場、數量多少、階梯怎麼分）已經在上面算完了，這裡只是把結果送過去
    // 執行，Executor 不會重新計算風控。
    const trade = await executorCall(env, 'POST', '/trade', {
      body: {
        signal_id: signalId,
        symbol: r.symbol,
        side: r.dir === 'long' ? 'Buy' : 'Sell',
        qty: String(qty),
        leverage: String(leverage),
        stop_loss: String(roundTick(r.stop, tickSize)),
        ladder: ladder.map((leg, i) => ({ name: leg.name, price: String(roundTick(leg.price, tickSize)), qty: String(legQtys[i]) })),
      },
    });
    if (trade.error) return { error: trade.error };

    const legOrders = trade.ladder.map((leg, i) => ({ name: leg.name, price: leg.price, fraction: ladder[i]?.fraction, qty: leg.qty, ...(leg.orderId ? { orderId: leg.orderId } : { error: leg.error }) }));

    // 記住這筆倉位，之後每次執行才知道要去比對它是不是已經平倉了、
    // 獲利有沒有過門檻要搬停損。同一個「幣種＋方向」如果本來就有追蹤中的
    // 紀錄會直接覆蓋——Bybit 單向模式下同幣種同方向本來就只會有一個聚合
    // 部位，第二筆訂單是加碼到同一個部位，不是開一個新的；代價是進場價會
    // 變成「最後一次加碼的價格」而不是均價，這裡先接受這個簡化，不做加權平均。
    if (env.SMC_KV) {
      await putOpenPos(env, `open-pos:${r.symbol}:${r.dir}`, {
        symbol: r.symbol, dir: r.dir, entry: r.entry, stop: r.stop, initialStop: r.stop,
        targets: r.targets, ladder: legOrders, tickSize,
        maxFavorableR: 0, beMoved: false, trailing: false,
        qty, riskAmount, leverage, grade: r.grade, score: r.score, openedAt: Date.now(),
        account: await executorMode(env),
      });
    }

    return { orderId: trade.orderId, qty, riskAmount, leverage, ladder: legOrders };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * 比對追蹤中的部位跟 Bybit 現在實際的持倉：追蹤中但現在不在了 = 平倉了，
 * 推一則結算通知。跟 /v5/position/closed-pnl 不一樣——那個端點官方文件跟
 * 社群回報都提到對 Demo 帳戶不穩定，這裡改用已經在用、確定可靠的
 * /v5/position/list（App 的「目前持倉」也是靠它），只是換一個角度：
 * 「原本追蹤的部位不見了」就代表平倉，用偵測到當下的市價回推大概的 R，
 * 不是交易所回報的精確成交價，這點會清楚寫在推播裡，不假裝比實際準確。
 */
async function checkClosedPositions(env) {
  if (!env.SMC_KV || !env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) return { checked: 0, closed: 0 };
  const tracked = await env.SMC_KV.list({ prefix: 'open-pos:' });
  if (!tracked.keys.length) return { checked: 0, closed: 0 };

  const real = await executorCall(env, 'GET', '/position');
  if (real.error) throw new Error(real.error);
  const stillOpen = new Set(
    (real?.positions ?? [])
      .filter((p) => Number(p.size) > 0)
      .map((p) => `open-pos:${p.symbol}:${p.side === 'Buy' ? 'long' : 'short'}`),
  );

  const mode = await executorMode(env);
  let closed = 0;
  for (const { name: key } of tracked.keys) {
    const raw = await env.SMC_KV.get(key);
    const pos = raw ? JSON.parse(raw) : null;
    // Executor 換了帳戶（Demo ↔ 真錢）：另一個帳戶的部位不歸現在管，靜靜刪掉追蹤紀錄，
    // 不發平倉通知、也不去現在的帳戶取消委託。舊紀錄沒有 account 欄位（都是 Demo 開的）；
    // 開倉當下查不到模式的記成 null，不會被當成別的帳戶刪掉
    const account = pos && (pos.account === undefined ? 'demo' : pos.account);
    if (pos && mode && account && account !== mode) {
      await deleteOpenPos(env, key);
      continue;
    }
    if (stillOpen.has(key)) continue;
    if (pos) {
      try {
        const prices = await getPrices([pos.symbol]);
        const exitPrice = prices[pos.symbol];
        if (exitPrice) await postDiscord(env, buildCloseEmbed(pos, exitPrice));
      } catch { /* 平倉通知失敗也要把追蹤紀錄刪掉，不然會卡住一直重試同一筆 */ }
      // 部位平倉了（不管是停損還是分批出場單打到），開倉時掛的那批分批
      // 出場限價單如果還有沒成交的殘單，取消掉——reduce-only 單獨留著不會
      // 加碼部位，但留著容易讓人誤會這幣種還在追蹤中。
      await executorCall(env, 'POST', '/cancel-all', { body: { symbol: pos.symbol } }).catch(() => {});
    }
    await deleteOpenPos(env, key);
    closed++;
  }
  return { checked: tracked.keys.length, closed };
}

/**
 * 追蹤中的部位如果獲利超過門檻，把 Bybit 上的停損單往有利的方向搬——
 * 套用跟 README「部位管理」那段驗證過的同一組規則（src/smc/manage.js 的
 * DEFAULT_MANAGEMENT）：
 *   maxFavorableR ≥ breakevenAtR（0.5）→ 停損搬到成本價 + 0.05R（多單）
 *   maxFavorableR ≥ trailFromR（1）  → 停損跟著最高獲利走，距離 0.5R
 * 停損只會愈移愈緊，不會反向鬆開。
 *
 * 分批出場的限價單開倉當下就掛好了，但實測發生過掛單當下失敗（限流／
 * 網路），失敗就記在 ladder 那一段的 error 欄位、之後沒人再管——變成
 * 部位有停損卻缺了某幾段（甚至全部）出場計畫，直到人工發現。這裡每次
 * 執行都會檢查 ladder 裡還留著 error 的那幾段，重新掛一次：當初失敗
 * 通常只是暫時性的，這個呼叫本身也是冪等的 reduce-only 限價單，重掛
 * 不會有副作用，掛成功就把 error 欄位清掉、失敗就留著等下一次執行再試。
 */
async function updateTrailingStops(env) {
  if (!env.SMC_KV || !env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) return { checked: 0, moved: 0, legsRepaired: 0 };
  const tracked = await env.SMC_KV.list({ prefix: 'open-pos:' });
  if (!tracked.keys.length) return { checked: 0, moved: 0, legsRepaired: 0 };

  const positions = [];
  const recent = recentFor(env.SMC_KV);
  for (const { name: key } of tracked.keys) {
    // 剛平倉刪掉的部位 list 可能還看得到，不能再寫回去（會「復活」）
    if (recent.has(key) && !recent.get(key).pos) continue;
    const raw = await env.SMC_KV.get(key);
    if (raw) positions.push({ key, pos: JSON.parse(raw) });
  }
  if (!positions.length) return { checked: 0, moved: 0, legsRepaired: 0 };

  let legsRepaired = 0;
  for (const { key, pos } of positions) {
    const failedLegs = (pos.ladder || []).map((leg, i) => ({ leg, i })).filter(({ leg }) => leg.error);
    if (!failedLegs.length) continue;
    let changed = false;
    for (const { leg, i } of failedLegs) {
      const legOrder = await executorCall(env, 'POST', '/add-exit-leg', {
        body: {
          symbol: pos.symbol,
          side: pos.dir === 'long' ? 'Sell' : 'Buy',
          qty: String(leg.qty),
          price: String(roundTick(leg.price, pos.tickSize || 0.01)),
        },
      }).catch((e) => ({ error: e.message }));
      if (legOrder.orderId) {
        pos.ladder[i] = { name: leg.name, price: leg.price, fraction: leg.fraction, qty: leg.qty, orderId: legOrder.orderId };
        changed = true;
        legsRepaired++;
      } else {
        pos.ladder[i] = { name: leg.name, price: leg.price, fraction: leg.fraction, qty: leg.qty, error: legOrder.error };
      }
    }
    if (changed) await putOpenPos(env, key, pos);
  }

  const prices = await getPrices(positions.map(({ pos }) => pos.symbol));
  let moved = 0;
  for (const { key, pos } of positions) {
    const price = prices[pos.symbol];
    if (!price) continue;
    // 突破單照回測的規則：固定止盈、停損不動（不保本、不追蹤）
    if (pos.management === 'fixed') continue;
    // EMA 交叉單等策略把自己的保本／追蹤參數存在部位上；SMC 用預設值
    const m = pos.management && typeof pos.management === 'object' ? { ...DEFAULT_MANAGEMENT, ...pos.management } : DEFAULT_MANAGEMENT;
    const long = pos.dir === 'long';
    const initialStop = Number.isFinite(pos.initialStop) ? pos.initialStop : pos.stop;
    const risk = Math.abs(pos.entry - initialStop);
    if (!(risk > 0)) continue;

    const favorableR = (long ? price - pos.entry : pos.entry - price) / risk;
    pos.maxFavorableR = Math.max(pos.maxFavorableR ?? 0, favorableR);

    let nextStop = pos.stop;
    if (!pos.beMoved && pos.maxFavorableR >= m.breakevenAtR) {
      const be = long
        ? pos.entry + risk * m.breakevenOffsetR
        : pos.entry - risk * m.breakevenOffsetR;
      if (long ? be > nextStop : be < nextStop) { nextStop = be; pos.beMoved = true; }
    }
    if (pos.maxFavorableR >= m.trailFromR) {
      const lockR = pos.maxFavorableR - m.trailGapR;
      const trailPx = long ? pos.entry + risk * lockR : pos.entry - risk * lockR;
      if (long ? trailPx > nextStop : trailPx < nextStop) { nextStop = trailPx; pos.trailing = true; }
    }

    if (nextStop !== pos.stop) {
      const result = await executorCall(env, 'POST', '/set-stop', {
        body: { symbol: pos.symbol, stop_loss: String(roundTick(nextStop, pos.tickSize || 0.01)) },
      }).catch((e) => ({ error: e.message }));
      if (!result.error) { pos.stop = nextStop; moved++; }
      // 搬不動就算了，下次執行再試，不影響其他部位
    }
    await putOpenPos(env, key, pos);
  }
  return { checked: positions.length, moved, legsRepaired };
}

function buildCloseEmbed(pos, exitPrice) {
  const base = pos.symbol.replace(/USDT$/, '');
  const long = pos.dir === 'long';
  // 用當初的停損算 R（停損移到成本後 pos.stop 會變，拿來算 R 會失真）
  const perUnit = Math.abs(pos.entry - (Number.isFinite(pos.initialStop) ? pos.initialStop : pos.stop));
  const r = perUnit > 0 ? ((long ? exitPrice - pos.entry : pos.entry - exitPrice) / perUnit) : 0;
  const win = r > 0;
  return {
    username: 'SMC 即時守門員',
    embeds: [{
      title: `${win ? '✅' : '❌'} ${base}/USDT ${long ? '做多' : '做空'} 已平倉（${modeLabel(pos.account === undefined ? 'demo' : pos.account)}）· ${r >= 0 ? '+' : ''}${r.toFixed(2)}R`,
      color: win ? 0x26a69a : 0xef5350,
      description: `進場 ${fmt(pos.entry)} → 平倉當下市價約 ${fmt(exitPrice)}（用偵測到平倉那一刻的市價估算，不是交易所回報的精確成交價，會有些微誤差）`,
      fields: [
        { name: '數量', value: String(pos.qty), inline: true },
        { name: '槓桿', value: `${pos.leverage}x`, inline: true },
        { name: '當初風險', value: `${fmt(pos.riskAmount)} USDT`, inline: true },
        TRAIL_STRATEGIES.has(pos.strategy)
          ? { name: '策略', value: `${pos.interval ?? '4h'} ${STRATEGY_NAME[pos.strategy]}（${pos.strategy === 'hma' ? '追蹤停損' : '保本＋追蹤'}）`, inline: true }
          : ALT_STRATEGIES.includes(pos.strategy)
            ? { name: '策略', value: `${pos.interval ?? '4h'} ${STRATEGY_NAME[pos.strategy]}（止盈 ${pos.targets?.[0]?.rr ?? 1}R）`, inline: true }
            : { name: '等級', value: `${pos.grade}（${pos.score} 分）`, inline: true },
      ],
      footer: { text: '僅供研究，非投資建議' },
      timestamp: new Date().toISOString(),
    }],
  };
}

/* ------------------------------------------------------------ 4 小時突破 */

const breakoutSymbols = (env) => {
  const list = String(cfg(env, 'BREAKOUT_SYMBOLS')).split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  return list.length ? list : BREAKOUT_DEFAULT_SYMBOLS;
};

/** 同時最多 limit 個請求（共用 IP 一次打太多容易被交易所限流） */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i).catch((e) => ({ error: e.message }));
    }
  }));
  return out;
}

const BYBIT_LINEAR_TF = { '1h': '60', '2h': '120', '4h': '240', '6h': '360', '1d': 'D' };

/** Bybit 合約（linear）K 棒：下單的是合約，判斷也看合約；有些幣在 Bybit 只有合約沒有現貨 */
async function fetchBybitLinearKlines(symbol, interval, limit) {
  const q = new URLSearchParams({ category: 'linear', symbol, interval: BYBIT_LINEAR_TF[interval], limit: String(Math.min(1000, limit)) });
  const res = await fetch(`https://api.bybit.com/v5/market/kline?${q}`);
  if (!res.ok) throw new Error(`bybit linear HTTP ${res.status}`);
  const data = await res.json();
  if (data.retCode !== 0 || !Array.isArray(data.result?.list) || !data.result.list.length) throw new Error(data.retMsg || 'bybit linear 沒有資料');
  return data.result.list
    .map((r) => ({ time: +r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }))
    .sort((a, b) => a.time - b.time);
}

/** Binance 公開行情鏡像（現貨）：api.binance.com／fapi 從 Cloudflare 常被地區封鎖（451），這個網域是給公開行情用的 */
async function fetchVisionKlines(symbol, interval, limit) {
  const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${Math.min(1000, limit)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('格式不對');
  return rows.map((r) => ({ time: +r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }));
}

const UPPER_SOURCES = {
  'binance-vision': (symbol, tf) => fetchVisionKlines(symbol, tf, GATE_BARS),
  // OKX 從 Cloudflare 共用 IP 常被限流（429）：等一下再試，最多 3 次
  okx: async (symbol, tf) => {
    for (let k = 0; ; k++) {
      try { return await PROVIDERS.okx.fetchKlines(symbol, tf, { limit: GATE_BARS }); } catch (e) {
        if (k >= 2 || !/429/.test(String(e?.message))) throw e;
        await new Promise((r) => setTimeout(r, 1200 * (k + 1)));
      }
    }
  },
  bybit: (symbol, tf) => PROVIDERS.bybit.fetchKlines(symbol, tf, { limit: GATE_BARS }),
  binance: (symbol, tf) => PROVIDERS.binance.fetchKlines(symbol, tf, { limit: GATE_BARS }),
};

/** 這個週期下一根 K 棒收盤還有幾秒（週線從星期一 00:00 UTC 起算） */
function secondsToClose(tf, now = Date.now()) {
  const ms = intervalToMs(tf);
  const off = tf === '1w' ? 4 * 864e5 : 0;
  return Math.max(60, Math.ceil((Math.floor((now - off) / ms) * ms + off + ms - now) / 1000) + 30);
}

/**
 * 上面週期現在的大／小結構（只用已收盤的 K 棒）。同一輪同一個幣／週期只算一次，算好存 KV 到那個週期下一根收盤。
 * 資料源依序：這筆計畫的資料源 → Binance 公開行情鏡像 → OKX（限流會重試）→ Bybit → Binance；
 * 全部失敗回 { st: null, error }（error 會寫進推播，才查得到原因）
 */
async function upperStructure(env, row, tf, cache) {
  const k = `${row.symbol}|${tf}`;
  if (!cache.has(k)) {
    cache.set(k, (async () => {
      const kvKey = `mtfst:${row.symbol}:${tf}`;
      if (env.SMC_KV) {
        const hit = await env.SMC_KV.get(kvKey).catch(() => null);
        if (hit) { try { return JSON.parse(hit); } catch { /* 重算 */ } }
      }
      const errors = [];
      for (const id of [...new Set([row.provider, 'binance-vision', 'okx', 'bybit', 'binance'].filter((x) => UPPER_SOURCES[x]))]) {
        let candles;
        try {
          candles = await UPPER_SOURCES[id](row.symbol, tf);
        } catch (e) { errors.push(`${id} ${String(e?.message ?? e).slice(0, 60)}`); continue; }
        if (!(candles?.length > 61)) { errors.push(`${id} 只有 ${candles?.length ?? 0} 根`); continue; }
        try {
          const st = structureOf(candles.slice(0, -1));
          if (st) {
            const out = { st, provider: id };
            if (env.SMC_KV) await env.SMC_KV.put(kvKey, JSON.stringify(out), { expirationTtl: secondsToClose(tf) }).catch(() => {});
            return out;
          }
          errors.push(`${id} 結構算不出來`);
        } catch (e) { errors.push(`${id} 分析失敗 ${String(e?.message ?? e).slice(0, 60)}`); }
      }
      console.error('mtf upper failed', row.symbol, tf, errors.join('；'));
      return { st: null, error: errors.join('；') || '沒有可用的資料源' };
    })());
  }
  return cache.get(k);
}

/** 照 BREAKOUT_PROVIDERS 的順序抓 K 棒；bybit-linear＝Bybit 合約。全部失敗就把每一家的錯誤一起丟出來 */
async function fetchKlinesAny(env, symbol, interval, limit) {
  const errors = [];
  for (const id of csv(cfg(env, 'BREAKOUT_PROVIDERS'))) {
    try {
      if (id === 'bybit-linear') {
        if (BYBIT_LINEAR_TF[interval]) return await fetchBybitLinearKlines(symbol, interval, limit);
        continue;
      }
      if (PROVIDERS[id]) return await PROVIDERS[id].fetchKlines(symbol, interval, { limit });
    } catch (e) { errors.push(`${id} ${e.message}`); }
  }
  throw new Error(errors.join('；') || '沒有可用的資料源');
}

/** EMA 交叉單的保本／追蹤參數（存在部位上，updateTrailingStops 照這個搬停損）；HMA 翻轉用自己的參數 */
function emaCrossManagement(env, strategy) {
  if (strategy === 'hma') {
    const be = Number(cfg(env, 'HMA_FLIP_BE_R'));
    return {
      breakevenAtR: be > 0 ? be : 1e9, // 0＝不移到成本（1e9 永遠到不了；不用 Infinity，存進 KV 會變 null）
      breakevenOffsetR: DEFAULT_MANAGEMENT.breakevenOffsetR,
      trailFromR: Number(cfg(env, 'HMA_FLIP_TRAIL_FROM_R')),
      trailGapR: Number(cfg(env, 'HMA_FLIP_TRAIL_GAP_R')),
    };
  }
  return {
    breakevenAtR: Number(cfg(env, 'EMA_CROSS_BE_R')),
    breakevenOffsetR: DEFAULT_MANAGEMENT.breakevenOffsetR,
    trailFromR: Number(cfg(env, 'EMA_CROSS_TRAIL_FROM_R')),
    trailGapR: Number(cfg(env, 'EMA_CROSS_TRAIL_GAP_R')),
  };
}

/**
 * 4 小時突破策略：每根 4h K 棒收盤後判斷一次清單上的幣，有訊號就市價進場。
 * EMA20／50 交叉（EMA_CROSS_ENABLED）用同一批 K 棒一起判斷，同一個幣兩種都有訊號時先下突破單。
 * 規則跟回測共用 src/strategies/breakout.js；出場是固定 1R 止盈（一張 reduce-only
 * 限價單）＋ 2 ATR 停損，之後都不動（updateTrailingStops 會跳過 management: 'fixed'）。
 * 同一根 K 棒只判斷一次（KV breakout:done:<週期>），同一個幣已經有部位（不管是
 * SMC 還是突破單）就不開，突破單最多同時 BREAKOUT_MAX_OPEN 張。
 */
async function runBreakout(env, { dry = false, regime = null } = {}) {
  const enabled = Object.keys(STRATEGY_CFG).filter((s) => cfg(env, `${STRATEGY_CFG[s]}_ENABLED`) === 'true');
  if (!enabled.length) return { enabled: false };
  if (!env.SMC_KV) return { skipped: 'no-kv' };
  // 每個策略可以只跑部分週期（<前綴>_TF）；這個週期沒有任何策略要判斷就整個跳過（省 K 棒請求）
  const intervals = breakoutIntervals(env).filter((iv) => enabled.some((s) => strategyRunsOn(env, s, iv)));
  // 每次 tick 的請求額度由所有週期共用（4h、6h 在 UTC 0／12 點會同時收盤）
  let budget = Number(cfg(env, 'BREAKOUT_BATCH_SIZE'));
  const results = {};
  for (const interval of intervals) {
    const use = Object.fromEntries(enabled.map((s) => [s, strategyRunsOn(env, s, interval)]));
    const r = await runBreakoutInterval(env, interval, { dry, use, budget, regime });
    budget -= r.used ?? 0;
    delete r.used;
    results[interval] = r;
  }
  if (intervals.length === 1) return results[intervals[0]];
  return {
    intervals: results,
    signals: Object.values(results).reduce((a, r) => a + (r.signals ?? 0), 0),
    orders: Object.values(results).flatMap((r) => r.orders ?? []),
  };
}

async function runBreakoutInterval(env, interval, { dry, use, budget, regime = null }) {
  const ms = INTERVAL_MS[interval];
  if (!ms) return { error: `不支援的週期 ${interval}` };

  const now = Date.now();
  const barOpen = Math.floor(now / ms) * ms - ms; // 剛收盤的那一根
  const bar = new Date(barOpen).toISOString();
  const doneKey = `breakout:done:${interval}`;
  if (!dry && (await env.SMC_KV.get(doneKey)) === String(barOpen)) return { skipped: 'already-checked', bar };
  const delayMin = (now - (barOpen + ms)) / 60000;
  if (delayMin > Number(cfg(env, 'BREAKOUT_MAX_DELAY_MIN'))) {
    if (!dry) await env.SMC_KV.put(doneKey, String(barOpen), { expirationTtl: 7 * 86400 });
    return { skipped: 'too-late', bar, delayMin: Math.round(delayMin) };
  }
  const signalOnly = cfg(env, 'ALT_SIGNAL_ONLY') === 'true';
  if (!dry && !signalOnly && env.LIVE_RESCAN !== '1' && !(await isAutoTradeEnabled(env))) return { skipped: 'auto-trade-off', bar };

  const opts = { lookback: Number(cfg(env, 'BREAKOUT_LOOKBACK')), stopAtr: Number(cfg(env, 'BREAKOUT_STOP_ATR')) };
  const emaOpts = { fast: Number(cfg(env, 'EMA_CROSS_FAST')), slow: Number(cfg(env, 'EMA_CROSS_SLOW')), stopAtr: Number(cfg(env, 'EMA_CROSS_STOP_ATR')) };
  const macdOpts = { stopAtr: Number(cfg(env, 'MACD_ZERO_STOP_ATR')) };
  const dirs = csv(cfg(env, 'BREAKOUT_DIRECTIONS'));
  // Cloudflare 的對外 IP 是共用的，一次打太多會被交易所限流（HTTP 429）：
  // 每次 tick 只判斷一批，被限流／還沒更新的幣留到下一次 tick 重試（每個幣最多 BREAKOUT_MAX_TRIES 次）
  const pendingKey = `breakout:pending:${interval}`;
  const saved = JSON.parse((await env.SMC_KV.get(pendingKey)) ?? 'null');
  const state = saved?.bar === barOpen ? saved : { bar: barOpen, pending: breakoutSymbols(env), tries: {} };
  const maxTries = Number(cfg(env, 'BREAKOUT_MAX_TRIES'));
  const batch = state.pending.slice(0, Math.max(0, budget));
  if (!batch.length) return { bar, waiting: 'batch-budget', remaining: state.pending.length, used: 0 };
  const scanned = await mapLimit(batch, Number(cfg(env, 'BREAKOUT_CONCURRENCY')), async (symbol) => {
    const candles = await fetchKlinesAny(env, symbol, interval, 300);
    const closed = candles.filter((c) => c.time + ms <= now);
    if (closed.at(-1)?.time !== barOpen) return { symbol, error: 'K 棒還沒更新到剛收盤那根' };
    // 同一個幣同一根有好幾種訊號時照這個順序下單（第一張成交後，後面的會因為已有部位被略過）
    const found = [];
    const bo = use.breakout && breakoutSignal(closed, opts);
    if (bo) found.push({ symbol, strategy: 'breakout', ...bo });
    const ec = use.ema && emaCrossSignal(closed, emaOpts);
    if (ec) found.push({ symbol, strategy: 'ema', ...ec });
    const mz = use.macd && macdZeroSignal(closed, macdOpts);
    if (mz) found.push({ symbol, strategy: 'macd', ...mz });
    const fo = use.fakeout && fakeoutSignal(closed);
    if (fo) found.push({ symbol, strategy: 'fakeout', ...fo });
    if (use.vol || use.st || use.gc || use.rsi || use.hma) {
      const pre = trendExtraIndicators(closed);
      for (const s of ['vol', 'st', 'gc', 'rsi', 'hma']) {
        const t = use[s] && trendExtraSignal(s, closed, closed.length - 1, pre);
        if (t) found.push({ symbol, strategy: s, ...t });
      }
    }
    return { symbol, found };
  });

  const retry = [];
  const failed = [];
  scanned.forEach((x, i) => {
    if (!x?.error) return;
    const symbol = batch[i];
    state.tries[symbol] = (state.tries[symbol] ?? 0) + 1;
    if (state.tries[symbol] < maxTries) retry.push(symbol);
    else failed.push(`${symbol}：${x.error}`);
  });
  state.pending = [...state.pending.slice(batch.length), ...retry];
  state.gaveUp = [...(state.gaveUp ?? []), ...failed];
  const found = scanned.flatMap((x) => x?.found ?? []).filter((x) => dirs.includes(x.dir));
  // BTC 大方向：跟 BTC 4h 超級趨勢反方向的訊號不開（worker/regime.js）
  const signals = found.filter((x) => regimeAllows(env, regime, x));
  const blockedByRegime = found.filter((x) => !signals.includes(x)).map((x) => `${x.symbol} ${x.strategy} ${x.dir}`);
  // 先記下進度再下單：中途出錯也不會在下一次 tick 重複進場（Executor 另有 signal_id 冪等）
  if (!dry) {
    if (state.pending.length) await env.SMC_KV.put(pendingKey, JSON.stringify(state), { expirationTtl: 86400 });
    else {
      await env.SMC_KV.put(doneKey, String(barOpen), { expirationTtl: 7 * 86400 });
      await env.SMC_KV.delete(pendingKey);
    }
  }

  const orders = [];
  if (signalOnly) {
    // 只推播：用現價算進場／停損／止盈，推到 Discord，絕對不下單
    const prices = signals.length ? await getPrices(signals.map((x) => x.symbol)).catch(() => ({})) : {};
    for (const sig of signals) {
      const plan = altPlan(env, sig, Number(prices[sig.symbol]) || sig.close);
      orders.push({ symbol: sig.symbol, strategy: sig.strategy, dir: sig.dir, signalOnly: true, ...(plan.skipped || plan.error ? plan : {}) });
      if (dry || plan.skipped || plan.error) continue;
      await postDiscord(env, buildAltSignalEmbed(env, sig, plan, interval)).catch(() => {});
    }
    return { bar, signals: signals.length, orders, remaining: state.pending.length, gaveUp: state.gaveUp.length, used: batch.length };
  }
  for (const sig of signals) {
    if (dry) { orders.push({ symbol: sig.symbol, strategy: sig.strategy, dir: sig.dir, dry: true }); continue; }
    const res = await breakoutOrder(env, sig, interval, barOpen);
    orders.push({ symbol: sig.symbol, strategy: sig.strategy, dir: sig.dir, ...res });
    if (res.orderId || res.error) await postDiscord(env, { ...buildBreakoutEmbed(sig, res, interval, res.account ?? await executorMode(env)), urgent: !res.orderId }).catch(() => {});
    // 真錢副本：同一個訊號另外照真錢帳戶的張數／權益判斷一次（跟 Demo 那張下不下無關）
    const liveEnv = liveMirrorEnv(env);
    if (liveEnv) {
      const lr = await breakoutOrder(liveEnv, sig, interval, barOpen).catch((e) => ({ error: e.message }));
      orders.at(-1).live = lr;
      if (lr.skipped === 'live-no-balance') await liveEnv.SMC_KV.put(`nobal:bar:${interval}`, String(barOpen), { expirationTtl: 86400 });
      if (lr.orderId || lr.error) await postDiscord(env, { ...buildBreakoutEmbed(sig, lr, interval, 'live'), urgent: !lr.orderId }).catch(() => {});
      else if (lr.skipped === 'live-no-balance' && !(await liveEnv.SMC_KV.get('nobal:notice'))) {
        await liveEnv.SMC_KV.put('nobal:notice', '1', { expirationTtl: 12 * 3600 });
        await postDiscord(env, { urgent: true, content: '💰 真錢帳戶（統一交易帳戶）是 0 USDT，真錢副本的單都先跳過，Demo 照跑。把 USDT 轉進統一交易帳戶後就會自動開始下單。（12 小時提醒一次）' }).catch(() => {});
      }
    }
    // 超級趨勢另外在使用者的真錢帳戶下一張（跟 Demo 那張無關，各下各的）
    if (sig.strategy === 'st') {
      try {
        const price = Number((await getPrices([sig.symbol]).catch(() => ({})))[sig.symbol]) || sig.close;
        const live = await placeTrendLive(env, sig, {
          interval, signalId: altSignalId(sig, interval, barOpen), price, plan: altPlan(env, sig, price),
          management: { ...DEFAULT_MANAGEMENT, ...emaCrossManagement(env) }, executorCall, postDiscord,
        });
        if (live) orders.at(-1).live = live;
      } catch (e) { orders.at(-1).live = { error: e.message }; }
    }
  }
  // 真錢副本：這根整根判斷完、真錢也都有錢下（沒有因為 0 元跳過）→ 真錢這根也算做完，不用重掃
  const liveDoneEnv = liveMirrorEnv(env);
  if (liveDoneEnv && !dry && !state.pending.length && (await liveDoneEnv.SMC_KV.get(`nobal:bar:${interval}`)) !== String(barOpen)) {
    await liveDoneEnv.SMC_KV.put(doneKey, String(barOpen), { expirationTtl: 7 * 86400 });
  }
  return {
    bar,
    checked: batch.length - retry.length - failed.length,
    retryLater: retry.length,
    ...(retry.length ? { sampleError: `${retry[0]}：${scanned[batch.indexOf(retry[0])]?.error}` } : {}),
    remaining: state.pending.length,
    ...(state.gaveUp.length ? { gaveUp: state.gaveUp.slice(0, 20) } : {}),
    signals: signals.length,
    ...(blockedByRegime.length ? { blockedByRegime } : {}),
    orders,
    used: batch.length,
  };
}

/**
 * 真錢補單（2026-12-05 使用者要的：真錢帳戶剛轉錢進來，14:00 那批訊號沒下到）：
 * Demo 還開著、開倉不到 LIVE_CATCHUP_HOURS 小時、真錢這個幣還沒有單的，用 Demo 的停損價在真錢補進場
 * （同一個 signal_id、同一套 breakoutOrder 判斷：張數上限、大方向、真錢已有倉位就不開、每單風險照真錢權益）。
 * 價格已經往有利方向跑超過 0.5R（追高）、或離停損不到 0.5R 就不補。每個幣每根 K 棒只試一次；真錢沒錢的不算，之後還會再試。
 */
async function liveCatchUp(env, live, regime) {
  const hours = Number(cfg(env, 'LIVE_CATCHUP_HOURS'));
  if (!(hours > 0)) return { skipped: 'off' };
  const now = Date.now();
  const demo = (await trackedPositions(env)).filter((p) => ALT_STRATEGIES.includes(p.strategy) && p.interval && p.bar
    && now - (p.openedAt || 0) < hours * 3_600_000 && Number.isFinite(p.initialStop ?? p.stop) && p.entry > 0);
  if (!demo.length) return { candidates: 0 };
  const liveHeld = new Set((await trackedPositions(live)).map((p) => p.symbol));
  const todo = [];
  for (const p of demo) {
    if (liveHeld.has(p.symbol)) continue;
    if (await live.SMC_KV.get(`catchup:done:${p.symbol}:${p.bar}`)) continue;
    todo.push(p);
  }
  if (!todo.length) return { candidates: 0 };
  const prices = await getPrices(todo.map((p) => p.symbol)).catch(() => ({}));
  const done = [], skipped = [];
  for (const p of todo) {
    const stop = p.initialStop ?? p.stop, origRisk = Math.abs(p.entry - stop), px = Number(prices[p.symbol]);
    if (!(px > 0) || !(origRisk > 0)) continue;
    const long = p.dir === 'long';
    const left = long ? px - stop : stop - px; // 離停損還有多遠
    const ran = long ? px - p.entry : p.entry - px; // 往有利方向跑了多少
    const mark = () => live.SMC_KV.put(`catchup:done:${p.symbol}:${p.bar}`, '1', { expirationTtl: 2 * 86400 });
    const label = `${p.symbol.replace(/USDT$/, '')} ${STRATEGY_NAME[p.strategy] ?? p.strategy}${long ? '多' : '空'}`;
    if (left < origRisk * 0.5) { await mark(); skipped.push(`${label}（離停損不到 0.5R）`); continue; }
    if (ran > origRisk * 0.5) { await mark(); skipped.push(`${label}（已經跑掉 ${(ran / origRisk).toFixed(1)}R）`); continue; }
    const sig = { symbol: p.symbol, dir: p.dir, strategy: p.strategy, stopPrice: stop, close: p.entry };
    if (!regimeAllows(env, regime, sig)) { await mark(); skipped.push(`${label}（跟大方向相反）`); continue; }
    const r = await breakoutOrder(live, sig, p.interval, p.bar).catch((e) => ({ error: e.message }));
    if (r.skipped === 'live-no-balance') break; // 真錢還沒錢：不記，之後再補
    await mark();
    if (r.orderId) done.push(`${label} 成交約 ${fmt(r.entry)}・停損 ${fmt(r.stop)}・風險 ${r.riskAmount.toFixed(1)}U・${r.leverage}x`);
    else skipped.push(`${label}（${r.error || r.skipped}${r.open != null ? ` ${r.open}/${r.maxOpen}` : ''}）`);
  }
  if (done.length || skipped.length) {
    await postDiscord(env, { urgent: true, embeds: [{ title: `💰真錢補單：${done.length} 張`, color: 0xf5a623,
      description: [...done.map((x) => `✅ ${x}`), ...skipped.map((x) => `⏭️ ${x}`)].join('\n').slice(0, 3800) }] }).catch(() => {});
  }
  return { done, skipped };
}

/**
 * 真錢重掃（補單的第二種情況）：真錢沒做完的那根 K 棒（真錢帳戶當時 0 元、或真錢副本上線前的那根），
 * 收盤 LIVE_CATCHUP_HOURS 小時內、真錢帳戶有錢時，用真錢自己的 KV 把那根重新判斷一次、照真錢的張數下單。
 * 進場延遲上限放寬到補單時間（平常是 BREAKOUT_MAX_DELAY_MIN）。
 */
async function liveRescan(env, live, regime) {
  const hours = Number(cfg(env, 'LIVE_CATCHUP_HOURS'));
  if (!(hours > 0)) return { skipped: 'off' };
  const enabled = Object.keys(STRATEGY_CFG).filter((s) => cfg(env, `${STRATEGY_CFG[s]}_ENABLED`) === 'true');
  const now = Date.now();
  const due = breakoutIntervals(env).filter((iv) => INTERVAL_MS[iv] && enabled.some((s) => strategyRunsOn(env, s, iv))).filter((iv) => {
    const ms = INTERVAL_MS[iv], bar = Math.floor(now / ms) * ms - ms;
    return now - (bar + ms) < hours * 3_600_000;
  });
  const todo = [];
  for (const iv of due) {
    const ms = INTERVAL_MS[iv], bar = Math.floor(now / ms) * ms - ms;
    if ((await live.SMC_KV.get(`breakout:done:${iv}`)) !== String(bar)) todo.push(iv);
  }
  if (!todo.length) return { intervals: 0 };
  const bal = await executorCall(live, 'GET', '/balance').catch((e) => ({ error: e.message }));
  if (bal.error || !(Number(bal.totalWalletBalance) > 0)) return { skipped: 'live-no-balance' };
  const renv = { ...live, LIVE_RESCAN: '1', BREAKOUT_MAX_DELAY_MIN: String(hours * 60) };
  let budget = Number(cfg(env, 'BREAKOUT_BATCH_SIZE'));
  const out = {};
  for (const iv of todo) {
    const use = Object.fromEntries(enabled.map((s) => [s, strategyRunsOn(env, s, iv)]));
    const r = await runBreakoutInterval(renv, iv, { dry: false, use, budget, regime });
    budget -= r.used ?? 0;
    out[iv] = { remaining: r.remaining, signals: r.signals, orders: (r.orders || []).map((o) => `${o.symbol.replace(/USDT$/, '')} ${o.strategy} ${o.orderId ? '已下單' : (o.skipped || o.error)}`) };
    const placed = (r.orders || []).filter((o) => o.orderId);
    if (placed.length) {
      await postDiscord(env, { urgent: true, embeds: [{ title: `💰真錢補單（重掃 ${iv}）：${placed.length} 張`, color: 0xf5a623,
        description: (r.orders || []).map((o) => `${o.orderId ? '✅' : '⏭️'} ${o.symbol.replace(/USDT$/, '')} ${STRATEGY_NAME[o.strategy] ?? o.strategy}${o.dir === 'long' ? '多' : '空'}${o.orderId ? `・停損 ${fmt(o.stop)}・風險 ${o.riskAmount?.toFixed(1)}U・${o.leverage}x` : `（${o.skipped || o.error}）`}`).join('\n').slice(0, 3800) }] }).catch(() => {});
    }
  }
  return out;
}

async function breakoutOrder(env, sig, interval, barOpen) {
  if (!env.EXECUTOR_URL || !env.EXECUTOR_HMAC_SECRET) return { skipped: 'no-keys' };
  const tracked = await trackedPositions(env);
  if (tracked.some((p) => p.symbol === sig.symbol)) return { skipped: 'has-position' };
  // 唐奇安組合持有的幣不開（單向持倉模式下會跟它的部位疊在一起）
  if ((await donchianHeld(env)).has(sig.symbol)) return { skipped: 'donchian-holds' };
  // 突破單跟 EMA 交叉單共用張數上限（回測的組合模擬就是這樣算的）；RSI 回歸、HMA 翻轉是試跑，各自的張數另外算、不佔 6 個順勢策略的名額
  // （回測：HMA 翻轉擠進共用的 5 張，整體反而變差，因為名額被搶）
  const pool = poolOf(sig.strategy);
  const alt = tracked.filter((p) => ALT_STRATEGIES.includes(p.strategy) && poolOf(p.strategy) === pool);
  const maxOpen = Number(cfg(env, SEPARATE_POOLS[sig.strategy] ?? 'BREAKOUT_MAX_OPEN'));
  if (maxOpen > 0 && alt.length >= maxOpen) return { skipped: 'max-open', open: alt.length, maxOpen };
  const maxSameDir = Number(cfg(env, 'BREAKOUT_MAX_SAME_DIR'));
  const sameDir = alt.filter((p) => p.dir === sig.dir).length;
  if (maxSameDir > 0 && sameDir >= maxSameDir) return { skipped: 'max-same-dir', sameDir, maxSameDir };
  // EMA 交叉、MACD 零軸、超級趨勢、黃金交叉：不設止盈，靠保本＋追蹤停損出場
  const isEma = TRAIL_STRATEGIES.has(sig.strategy);

  try {
    const [wallet, instrument, prices] = await Promise.all([
      executorCall(env, 'GET', '/balance'),
      executorCall(env, 'GET', '/instrument', { query: { symbol: sig.symbol } }),
      getPrices([sig.symbol]).catch(() => ({})),
    ]);
    if (wallet.error) return { error: `查餘額失敗：${wallet.error}` };
    if (instrument.error) return { error: `查合約資訊失敗：${instrument.error}` };
    const { qtyStep, minQty, tickSize, maxLeverage } = instrument;
    const available = Number(wallet.totalAvailableBalance ?? 0);
    const equity = Number(wallet.totalWalletBalance ?? available);
    // 真錢帳戶沒錢：不算下單失敗（不然每個訊號都推一則緊急通知），呼叫端 12 小時提醒一次
    if (!(equity > 0)) return env.EXECUTOR_ACCOUNT === 'live' ? { skipped: 'live-no-balance' } : { error: '帳戶餘額為 0' };

    const long = sig.dir === 'long';
    const plan = altPlan(env, sig, Number(prices[sig.symbol]) || sig.close);
    if (plan.skipped || plan.error) return plan;
    const { entry, stop, tp, tpR, risk } = plan;

    const riskPct = Number(cfg(env, 'BREAKOUT_RISK_PCT'));
    const riskAmount = (equity * riskPct) / 100;
    let qty = roundStep(riskAmount / risk, qtyStep);
    let leverage = Math.min(Number(cfg(env, 'BREAKOUT_LEVERAGE')), maxLeverage);
    // 真錢帳戶是逐倉：槓桿要低到強平價一定在停損外面（跟真錢超級趨勢同一套 safeLev）
    const liveAcct = env.EXECUTOR_ACCOUNT === 'live';
    if (liveAcct) leverage = Math.min(leverage, safeLev(risk / entry, maxLeverage));
    // 單筆保證金上限（跟 SMC 共用 AUTO_TRADE_MAX_MARGIN_PCT）：先拉高槓桿，還不夠才縮量
    const maxMargin = available * (Number(cfg(env, 'AUTO_TRADE_MAX_MARGIN_PCT')) / 100);
    if (maxMargin > 0 && (qty * entry) / leverage > maxMargin) {
      const cap = liveAcct ? Math.min(maxLeverage, safeLev(risk / entry, maxLeverage)) : maxLeverage;
      leverage = Math.min(cap, Math.max(leverage, Math.ceil((qty * entry) / maxMargin)));
      if ((qty * entry) / leverage > maxMargin) qty = roundStep((maxMargin * leverage) / entry, qtyStep);
    }
    if (!(qty >= minQty)) return { error: `算出數量 ${qty} 小於最小下單量 ${minQty}` };
    const minSizePct = Number(cfg(env, 'AUTO_TRADE_MIN_SIZE_PCT'));
    const sizePct = ((qty * risk) / riskAmount) * 100;
    if (minSizePct > 0 && sizePct < minSizePct) return { skipped: 'too-small', sizePct: Math.round(sizePct), minSizePct };

    const trade = await executorCall(env, 'POST', '/trade', {
      body: {
        signal_id: altSignalId(sig, interval, barOpen),
        symbol: sig.symbol,
        side: long ? 'Buy' : 'Sell',
        qty: String(qty),
        leverage: String(leverage),
        stop_loss: String(roundTick(stop, tickSize)),
        ladder: isEma ? [] : [{ name: 'TP1', price: String(roundTick(tp, tickSize)), qty: String(qty) }],
      },
    });
    if (trade.skipped) return { skipped: trade.skipped }; // 真錢帳戶這個幣已經有倉位／掛單（使用者自己的），不開
    if (trade.error) return { error: trade.error };
    const ladder = (trade.ladder || []).map((leg) => ({ name: leg.name, price: leg.price, fraction: 1, qty: leg.qty, ...(leg.orderId ? { orderId: leg.orderId } : { error: leg.error }) }));
    const account = await executorMode(env);

    await putOpenPos(env, `open-pos:${sig.symbol}:${sig.dir}`, {
      symbol: sig.symbol, dir: sig.dir, entry, stop, initialStop: stop,
      targets: isEma ? [] : [{ name: 'TP1', price: tp, rr: tpR }], ladder, tickSize,
      maxFavorableR: 0, beMoved: false, trailing: false,
      strategy: sig.strategy ?? 'breakout', management: isEma ? emaCrossManagement(env, sig.strategy) : 'fixed', interval, bar: barOpen,
      qty, riskAmount, leverage, openedAt: Date.now(), account,
    });
    return { orderId: trade.orderId, qty, riskAmount, leverage, entry, stop, tp, ladder, account };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * 順勢策略的進場／停損／止盈（下單跟「只推播」共用）。
 * 假突破反手的停損是固定價格（假突破極值外），其他策略是離進場價固定距離；
 * EMA 交叉、MACD 零軸、超級趨勢、黃金交叉不設止盈，靠保本＋追蹤停損出場。
 */
function altPlan(env, sig, entry) {
  const long = sig.dir === 'long';
  const isEma = TRAIL_STRATEGIES.has(sig.strategy);
  const risk = sig.stopPrice ? (long ? entry - sig.stopPrice : sig.stopPrice - entry) : sig.stopDistance;
  const stop = sig.stopPrice ?? (long ? entry - risk : entry + risk);
  if (sig.stopPrice && !(risk > 0)) return { skipped: 'past-stop', entry, stop };
  // 收盤後價格已經跑到停損附近：停損太近倉位會太大、手續費也吃掉大半 R（回測同樣不做）
  if (sig.stopPrice && sig.atr > 0 && risk < FAKEOUT_DEFAULTS.minRiskAtr * sig.atr) return { skipped: 'too-close-to-stop', entry, stop };
  const tpR = isEma ? null : Number(cfg(env, sig.strategy === 'vol' ? 'VOL_BREAK_TP_R' : 'BREAKOUT_TP_R'));
  const tp = isEma ? null : long ? entry + risk * tpR : entry - risk * tpR;
  if (!(risk > 0) || !(stop > 0)) return { error: '停損距離異常' };
  return { entry, stop, tp, tpR, risk, isEma };
}

/**
 * 自營商考試帳戶的建議倉位（PROP_ACCOUNT_SIZE 有設才算）：
 * 每筆風險 PROP_RISK_PCT %、手續費算進停損、槓桿不超過 PROP_MAX_LEVERAGE。
 * 考試帳戶在另一個平台手動下單，這裡只給數量，不會幫忙下單。
 */
function propSizing(env, entry, stop) {
  const account = Number(cfg(env, 'PROP_ACCOUNT_SIZE'));
  if (!(account > 0)) return null;
  const r = sizePosition({
    equity: account, entry, stop,
    riskPct: Number(cfg(env, 'PROP_RISK_PCT')),
    maxLeverage: Number(cfg(env, 'PROP_MAX_LEVERAGE')),
    feePct: Number(cfg(env, 'PROP_FEE_PCT')),
  });
  return r.error ? null : { account, ...r };
}

function propField(p) {
  if (!p) return [];
  const qty = p.qty >= 100 ? Math.floor(p.qty) : p.qty >= 1 ? Math.floor(p.qty * 100) / 100 : Number(p.qty.toPrecision(3));
  return [{
    name: `🎯 考試帳戶（${p.account}）`,
    value: `數量 **${qty}** 顆 · 倉位 ${fmt(p.notional)} USDT · ${p.leverage.toFixed(2)} 倍\n打到停損約 -${p.lossAtStop.toFixed(1)}（含手續費）`
      + (p.limitedBy === 'leverage' ? '\n⚠️ 停損太近，已壓到槓桿上限，實際風險比設定小' : '')
      + `\n下單前先到考試守門員確認今天還能虧多少：${PROP_PAGE_URL}`,
  }];
}

const PROP_PAGE_URL = 'https://a0985488367-source.github.io/-/prop/';

/** 只推播、不下單的順勢策略訊號（ALT_SIGNAL_ONLY）：給手動下單（例如考試帳戶）用 */
function buildAltSignalEmbed(env, sig, plan, interval) {
  const base = sig.symbol.replace(/USDT$/, '');
  const long = sig.dir === 'long';
  const name = STRATEGY_NAME[sig.strategy] ?? '突破';
  const stopAtr = TREND_EXTRA_STOP_ATR[sig.strategy] ?? 2;
  const manage = plan.isEma
    ? '不設止盈：賺到 1R 把停損移到成本，賺到 1.5R 後停損跟著價格走（追蹤停損）。'
    : `止盈 ${plan.tpR}R，之後不移動停損。`;
  return {
    username: 'SMC 即時守門員',
    embeds: [{
      title: `📣 ${base}/USDT ${interval} ${name}${long ? '做多' : '做空'}（訊號，不自動下單）`,
      color: long ? 0x26a69a : 0xef5350,
      description: `剛收盤出現${name}訊號，建議市價進場。停損 ${sig.stopPrice ? '在假突破極值外' : `${stopAtr} ATR`}；${manage}`,
      fields: [
        { name: '進場約', value: fmt(plan.entry), inline: true },
        { name: '停損', value: `${fmt(plan.stop)}（${((plan.risk / plan.entry) * 100).toFixed(2)}%）`, inline: true },
        plan.isEma ? { name: '止盈', value: '不設（追蹤停損）', inline: true } : { name: `止盈（${plan.tpR}R）`, value: fmt(plan.tp), inline: true },
        ...propField(propSizing(env, plan.entry, plan.stop)),
        { name: '看圖', value: `[在 TradingView 開啟](${tradingViewUrl(sig.symbol, interval)})` },
      ],
      footer: { text: '回測有穩定優勢的 6 個順勢策略之一 · 僅供研究，非投資建議' },
      timestamp: new Date().toISOString(),
    }],
  };
}

function buildBreakoutEmbed(sig, res, interval, mode = null) {
  const base = sig.symbol.replace(/USDT$/, '');
  const long = sig.dir === 'long';
  const ok = !!res.orderId;
  const isEma = TRAIL_STRATEGIES.has(sig.strategy);
  const name = STRATEGY_NAME[sig.strategy] ?? '突破';
  const up = sig.breakoutDir === 'long';
  const side = long ? '之上' : '之下';
  const fakeoutWhy = `${up ? '結構高點被突破' : '結構低點被跌破'}後沒有延續，收盤${up ? '跌破' : '站上'}最近的小波段${up ? '低' : '高'}點、回到突破線內（MSS），`
    + `反手市價${long ? '做多' : '做空'}；停損在假突破${up ? '最高' : '最低'}點外、止盈 1R，之後不移動停損。`;
  const why = {
    macd: `MACD ${long ? '由負轉正' : '由正轉負'}、收在 EMA200 ${side}`,
    st: `超級趨勢翻${long ? '多' : '空'}`,
    gc: `SMA50 ${long ? '上穿' : '下穿'} SMA200（${long ? '黃金' : '死亡'}交叉）`,
    rsi: `RSI(14) ${long ? '從 30 以下回到 30 以上' : '從 70 以上跌回 70 以下'}、收在 EMA200 ${side}`,
    hma: `Hull 均線 HMA(55) 轉${long ? '上' : '下'}、收在 EMA200 ${side}`,
  }[sig.strategy] ?? `EMA20 ${long ? '上穿' : '下穿'} EMA50、收在 EMA200 ${side}`;
  const stopAtr = TREND_EXTRA_STOP_ATR[sig.strategy] ?? 2;
  const tpR = res.tp != null && res.entry != null && res.stop != null ? Math.round(Math.abs(res.tp - res.entry) / Math.abs(res.entry - res.stop) * 10) / 10 : 1;
  const fixedWhy = sig.strategy === 'vol'
    ? `成交量放大到均量 2 倍以上、收盤${long ? '突破近 20 根高' : '跌破近 20 根低'}點（EMA200 ${side}），市價進場；停損 2 ATR、止盈 ${tpR}R，之後不移動停損。`
    : `收盤${long ? '突破' : '跌破'}近 55 根${long ? '高' : '低'}點，市價進場；停損 2 ATR、止盈 ${tpR}R，之後不移動停損。`;
  return {
    username: 'SMC 即時守門員',
    embeds: [{
      title: `${isEma ? '📈' : sig.strategy === 'fakeout' ? '🔄' : '🚀'} ${base}/USDT ${interval} ${name}${long ? '做多' : '做空'}${ok ? ` · 🤖 已下單（${modeLabel(mode)}）` : mode === 'live' ? '（💰真錢）' : ''}`,
      color: ok ? (long ? 0x26a69a : 0xef5350) : 0x9e9e9e,
      description: !ok
        ? `有${name}訊號，但下單失敗：${res.error}`
        : isEma
          ? sig.strategy === 'hma'
            ? `${why}，市價進場；停損 ${stopAtr} ATR，賺 1.5R 後停損跟著走（距離 1.5R），不移到成本、不設止盈。`
            : `${why}，市價進場；停損 ${stopAtr} ATR，賺 1R 移到成本、1.5R 後追蹤停損，不設止盈。`
          : sig.strategy === 'fakeout' ? fakeoutWhy : fixedWhy,
      fields: ok ? [
        { name: '進場約', value: fmt(res.entry), inline: true },
        { name: '停損', value: fmt(res.stop), inline: true },
        isEma ? { name: '止盈', value: '不設（追蹤停損）', inline: true } : { name: `止盈（${tpR}R）`, value: fmt(res.tp), inline: true },
        { name: '數量', value: String(res.qty), inline: true },
        { name: '槓桿', value: `${res.leverage}x`, inline: true },
        { name: '風險', value: `${fmt(res.riskAmount)} USDT`, inline: true },
      ] : [],
      footer: { text: '僅供研究，非投資建議' },
      timestamp: new Date().toISOString(),
    }],
  };
}
