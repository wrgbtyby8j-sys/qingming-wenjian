# 《青冥問劍》公開版免費部署指南

程式已準備好，部署只需要一個免費主機帳號。兩條路：

## A. Render（免信用卡，最簡單；適合先試玩）
- 免費 Web Service：512MB RAM、每月 750 小時、免信用卡。
- 缺點：15 分鐘沒人連線就休眠，下一個玩家要等約 1 分鐘喚醒；
  檔案系統不保存，休眠/重啟後 SQLite 帳號與角色會重置。
  所以這條適合「先讓朋友點開玩玩看」，不適合長期保存玩家資料。
- 步驟：
  1. 到 render.com 用 GitHub 或 Email 註冊（免費，不用綁卡）。
  2. 把本專案推到一個 GitHub repo（或用 Render 的手動部署）。
  3. Render 後台 New → Web Service → 連結 repo；
     Build Command: `npm ci --omit=dev`，Start Command: `npm start`，
     Instance Type 選 Free。
  4. Environment 加 `GM_TOKEN` = 自己想的一串隨機字（GM 後台金鑰）。
  5. 部署完成會得到 `https://qingming-wenjian.onrender.com` 之類的網址，
     分享給朋友就能註冊一起玩；GM 後台在 `/gm?key=你的GM_TOKEN`。

## B. Northflank（免費、常開、資料保存；需信用卡驗證）
- Developer Sandbox 免費：2 個服務、不休眠、可掛持久化 volume。
- 缺點：註冊要綁信用卡做身分驗證（免費額度內不扣款，但要自己確認條款）。
- 步驟：
  1. 到 northflank.com 註冊並完成驗證。
  2. New Service → 從 Git repo 或 Dockerfile 部署本專案，Port 8787。
  3. 加 Volume 掛到 `/data`，環境變數 `DB_PATH=/data/data.db`、
     `GM_TOKEN`=隨機字串。
  4. 開啟公開 HTTPS 網址，分享即可；帳號角色會保存在 volume。

## 注意
- 遊戲完全免費、無儲值、無收款功能；不要在主機上開啟任何付費升級，
  除非你自己決定。
- GM_TOKEN 不要公開分享；`data.db` 不要上傳到公開 repo。
- 正式長期營運（幾百人同時在線）仍建議 VPS + 網域 + 備份，
  見 README.md 的成本級距。

## v0.2 更新部署
- 推上 GitHub main 後 Render 自動重新部署；舊帳號資料庫會自動 migration 補新欄位與裝備表。
- Render 免費方案休眠後資料可能重置的限制仍然存在，未解決。
- 前端使用 Three.js CDN（cdnjs），玩家裝置需能連外網載入。
