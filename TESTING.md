# 測試紀錄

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
