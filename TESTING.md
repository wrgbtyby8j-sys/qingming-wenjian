# 測試紀錄

日期：2026-12-21
環境：Node v24.22.1、`node:sqlite` 可用、依賴只有 `ws`。

## 指令

```bash
cd ~/workspace/qingming-public
npm install
npm test
```

測試程式 `test/e2e.js` 會自己啟動伺服器（port 18787、暫存資料庫），
用兩個模擬客戶端同時連線，測完殺掉伺服器、重啟再驗證資料保存。

## 結果（實際輸出摘要）

```
PASS  註冊帳號 A
PASS  註冊帳號 B
PASS  錯誤密碼被拒絕
PASS  兩帳號登入取得 token
PASS  A 看得到 B 在線  players=2
PASS  B 看得到 A 在線
PASS  線上人數顯示 2
PASS  移動同步（B 看到 A 移動）  x 600 -> 790
PASS  全服聊天同步到 B
PASS  攻擊命中且傷害由伺服器判定（非前端假造 999999）  hits=5 dmg=18,17,24,25,21
PASS  擊殺妖獸並由伺服器發獎
PASS  獎勵入帳（靈石/擊殺數增加）  stones=116 kills=1
PASS  GM 數據：線上/帳號/角色  {"online":2,"accounts":2,"characters":2,...}
PASS  重啟後帳號可登入
PASS  重啟後角色資料保留  stones=116 kills=1
ALL TESTS PASSED
```

證明了：互相看得到、移動同步、聊天同步、戰鬥與獎勵由伺服器判定
（前端故意送 `dmg:999999` 被忽略，實際傷害 17–25）、GM 數據正確、
伺服器重啟後帳號與角色（含靈石/擊殺數）還在。

## 未驗證 / 說明

- 截圖：此環境沒有瀏覽器可截圖，未附；請在本機 `npm start` 後開
  http://localhost:8787 實際看畫面（WebGL 渲染、虛擬搖桿、劍訣按鈕）。
- 壓力測試未做：幾百人同時在線的效能未驗證，不要宣稱撐得住開服人潮。
- 世界妖王團戰的完整擊殺流程未在自動測試中跑完（血量 3000 需多人長時間打），
  邏輯與一般妖獸共用同一套伺服器判定，傷害排行與分獎程式已寫好待實測。
