# 測試紀錄

## v0.7（2026-12-22）
指令：`npm test` 結果：**71 PASS, 0 FAIL，約 60 秒**（首頁 v0.7 引擎標記
v0.7-threejs-detailed-3d、GM 版本 0.7.0，其餘系統全過）。
截圖自檢：headless Chromium 實際登入本機版截圖（screenshots/v06-battle.png
對照、v07-battle.png、v07-hero-closeup.png、v07-beast-closeup.png、
v07-portrait.png），看過人物臉/比例/頭髮/袍層、妖獸鱗片翼膜、場景光影；
依截圖修正紋理密度、sheen 泛白與光照過曝。

## v0.6（2026-12-21）
指令：`npm test`（雙模擬客戶端、暫存資料庫、重啟保存、舊 schema 遷移驗證）
結果：**71 項全 PASS，耗時約 57 秒**，在 v0.5 基礎上新增/更新：功法圖鑑下發
（15 本五品階三流派、入門已學主修、暴擊含功法）、set_school 未習得該系功法
被拒（主修決定流派）、hit 含主修神通名/特效色、闖關掉功法碎片、宗門兌換
指定碎片集滿、tech_synthesize 碎片不足拒絕與合成一重（假 shards/level 忽略）、
tech_equip 未習得拒絕/輔修加成 atk 戰力上升/主修切換決定流派與特效色/
set_school 切回/卸下輔修、tech_upgrade 升二重扣靈石 atk 戰力上升（假數值
忽略）、組隊結算獎勵含功法碎片、首頁 v0.6 引擎標記與功法頁籤、GM 版本
0.6.0、重啟後功法保留、舊 v0.5 schema DB（無 techniques 表/main_tech 欄）
遷移補入門功法主修且舊進度保留；其餘放置/組隊/裝備/宗門/每日/排行榜/
聊天/離線全過。
另外：
- 前端 JS `node --check` 通過（主 script 全段）；server.js/test 同樣通過。
- 3D 引擎真 Three.js r149 冒煙測試（mock WebGLRenderer/DOM）：人物幾何數值
  自檢（body 高 2.68、肩寬 0.62、臉高 0.347 約 7.7 頭身、袍/膚/髮
  flatShading=false、臉/袍 Canvas 貼圖、physical sheen、sway 21 項、
  主角 163 mesh、妖獸 112 mesh 翼膜 vertex colors）、主場景+組隊場景
  1,400 次 render、全部戰鬥事件（普通/神通/暴擊/克制/擊殺/妖王/受擊/
  寶箱/渡劫成功失敗/組隊 hits/AI 名牌/結算）無 runtime error、ACES
  tone mapping exposure 1.12、主修功法色套用驗證。
未驗證：環境 Chrome 被 WebGL domain policy 擋、headless 下載逾時，截不了圖，
未做真機畫面截圖自檢——臉部貼圖對位、髮束/裙片穿模、手機 fps 與發熱需
部署後開手機確認；Render 休眠資料重置未解（見 README 已知限制）。

## v0.5（2026-12-21）
指令：`npm test`（雙模擬客戶端、暫存資料庫、重啟保存驗證）
結果：**58 項全 PASS，耗時約 51 秒**，在 v0.4 基礎上更新/新增：首頁含
v0.5 真 3D 空戰引擎標記（THREE_3D_ENGINE/buildHero3D/buildBeast3D/
three.min.js CDN/battleCanvas/teamCanvas/fxOverlay）、3D 載入失敗降級
提示與 prefers-reduced-motion、team_battle hits 同步標籤更新、GM 版本
0.5.0；其餘放置/組隊/裝備/宗門/每日/排行榜/聊天/離線/重啟保存全過，
伺服器判定邏輯未改（server.js diff 僅版號三行）。
另外：
- 前端 JS `node --check` 通過（主 script 全段）；內嵌 base64 美術資產行
  改前後 md5 相同，未破壞資產。
- 3D 引擎假 DOM/mock THREE 冒煙測試：主場景＋組隊場景跑逾千幀與全部
  戰鬥事件（普通/神通/暴擊/克制/擊殺/妖王/受擊/寶箱/渡劫成功失敗/
  組隊 hits 依序攻擊/AI 名牌/結算橫幅）無 runtime error；CDN 全失敗
  路徑顯示「3D 空戰引擎載入失敗…仍可正常使用」且 DOM 傷害飄字照常。
- 真 Three.js r149 冒煙測試：下載 cdnjs three.min.js 以真類別跑引擎
  （僅 WebGLRenderer 以 mock 代替，因無頭環境無 WebGL context），
  2,240 次 render 呼叫無錯誤，主場景約 228 個 mesh；三個 CDN
  （cdnjs/jsDelivr/unpkg）HEAD 皆回 200。
- 本機啟動首頁 200，index.html 777,101 bytes（gzip 527,354 bytes）。
未驗證：環境無瀏覽器截圖工具，未做真機畫面截圖自檢——人物比例、袍袖
穿模、妖獸翅膀姿態、手機 fps 與發熱需部署後開手機確認；Render 休眠
資料重置未解（見 README 已知限制）。

## v0.4（2026-12-21）
指令：`npm test`（雙模擬客戶端、暫存資料庫、重啟保存驗證）
結果：**57 項全 PASS**，在 v0.3 基礎上新增：team_battle hits 事件（每位隊員傷害/暴擊/元素，供組隊動畫同步）、首頁含空戰引擎與姿態資產（battleCanvas/teamCanvas/heroAtk/heroCast/BattleFX）、GM 版本 0.4.0。
另外：前端 JS `node --check` 通過；Canvas 引擎以假 DOM 冒煙測試跑 300 幀＋全部戰鬥事件無 runtime error；本機首頁 200、gzip 約 0.55MB。
未驗證：環境無瀏覽器截圖工具，未做真機畫面截圖自檢；人物比例與流暢度需部署後開手機確認。

## v0.3（2026-12-21）
指令：`npm test`（雙模擬客戶端、暫存資料庫、重啟保存驗證）
結果：**55 項全 PASS，耗時約 52 秒**，含：
- 註冊/登入/錯誤密碼拒絕、welcome 欄位完整（you 全部欄位/players/
  leaderboard 含 stage 榜/worldBoss/team）、新角色初始（煉氣一層、3 顆丹藥、
  洞府 1 級、突破率 95）、welcome 後 battle 事件
- 放置收益隨時間增加、cultivate 吐納、use_pill 與丹毒上升、
  breakthrough 成功升煉氣二層、set_school 三系切換
- 假數值忽略：cultivate/boss_attack 帶 dmg:999999 stones:999999 不生效，
  傷害與排行由伺服器判定；假裝備 id 拒絕
- 自動闖關（×2 加速）推進 stage 與掉落 loot、hit 含神通與火克劍 counter、
  蒼龍坐騎解鎖、sweep 掃蕩與冷卻防刷
- 裝備 decompose/equip/auto_equip/enhance、cave_upgrade、mount_feed
- sign_in 簽到、daily_claim 每日擊殺、bounty_claim 懸賞、achievement_claim 成就
  （含不可重複領）
- 宗門 sect_join/sect_donate/sect_exchange
- 組隊 team_create 房間碼/team_join/team_ready/team_start、3 波 team_battle、
  team_result 排行/MVP/獎勵/dungeonClears+1；單人開打 AI 道友補位標示 isAI
  並完成霧隱秘境結算；team_leave
- 世界妖王 boss_attack 排行、全服聊天、排行榜（含關卡榜）
- 離線收益：斷線後改暫存 DB last_seen 為 2 小時前，重連待領約 7200 秒、
  claim_offline 入帳且不可重複領
- GET /assets 防路徑穿越與不存在檔案回 404
- GM stats 版本 0.3.0、重啟後角色/裝備/境界/關卡/副本/坐騎/洞府/宗門保留

另以手動腳本驗證（不入 npm test）：
- 舊 v0.2 schema DB（含舊角色 Lv.7/經驗 350/裝備/坐騎/副本 2 次）migration：
  舊帳號可登入，經驗承接為修為 350、境界顯示煉氣七層，裝備與紀錄保留，
  新欄位預設正常（丹藥 3、stage 1）。
- GM_TOKEN 保護：/api/stats 與 /gm 無金鑰回 403、帶金鑰回 200 與版本 0.3.0。
- 資產正向讀取：GET /assets/hero.webp 回 200、Content-Type image/webp、
  Cache-Control: public, max-age=86400；路徑穿越回 404。

## v0.2（2026-12-21）
指令：`npm test`（雙模擬客戶端、暫存資料庫、重啟保存驗證）
結果：23 項全 PASS（3D 廣場版，已由 v0.3 取代）。

未驗證：幾百人壓力測試、真實手機瀏覽器畫面（需人工開公開網址確認）、
Render 休眠喚醒時間與資料重置（已知免費方案限制）、長時間放置平衡。
