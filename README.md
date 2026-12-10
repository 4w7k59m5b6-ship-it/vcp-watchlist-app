# VCP Watchlist App (`vcp-watchlist-app`)

免費、零後端嘅手機版美股 VCP 自選行情 PWA，直接讀取 `vcp_auto_bot` 每日同步至 **Alpaca `VCP` Watchlist** 嘅股票名單，並以免費 Alpaca IEX 快照實時顯示**價格、升跌幅（預設紅升綠跌）、成交量**及美股三大指數 ETF（DIA / QQQ / SPY）。

## 安全設計（方案 A）
- 原始碼**完全不包含**任何 API Key 或個人股票清單，可安全放於 Public Repo 開啟免費 **GitHub Pages**。
- 首次打開網頁時填入你嘅 Alpaca Paper `Key ID` 與 `Secret Key`，金鑰只會儲存在你手機瀏覽器本機（`localStorage`），不會上傳至任何第三方伺服器。

## Plan A / B / Pivot / 止損價位（可選）
價位來自 Private repo `vcp_auto_bot` 嘅 `output/vcp_candidates.json`（每次排程跑完自動更新），網頁用你自己嘅唯讀 Token 直接讀取，Token 只存喺手機 `localStorage`。

建立 Token：GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate：
- **Repository access**：Only select repositories → 只揀 `vcp_auto_bot`
- **Repository permissions**：
  - 只睇 Plan A / B 價位：`Contents` → **Read-only**
  - 如要使用 **「持倉」分頁跨裝置記錄買入／止損／2R・3R 賣出目標**（寫入 `vcp_auto_bot/data/my_positions.json`）：`Contents` → **Read and write**（其餘全部 No access）
- Expiration 最長一年，到期要重新貼一個新 Token

然後喺 App ⚙ 設定貼入「GitHub 唯讀 Token」。每隻股會顯示 `A / B / 止損` 同現價距離 B 價嘅百分比（已破 B 會高亮）；價位資料超過 4 日未更新會轉灰並提示。

## 本機執行（Local Deployment）
改完程式碼想即刻預覽（唔使等 GitHub Pages 部署排隊），直接用 Python 起一個本機靜態伺服器：

```powershell
python -m http.server 8765 --bind 127.0.0.1 --directory "c:\Users\user\OneDrive\Documents\GitHub\vcp-watchlist-app"
```

然後用瀏覽器打開 `http://127.0.0.1:8765/`（因網域與 GitHub Pages 不同，首次開本機版需喺右上角 `⚙` 填一次本機 `localStorage` 設定；之後修改檔案只需按 `F5` 即時刷新）。

## 開啟 GitHub Pages 步驟
1. 在 GitHub 建立新 Public Repo `vcp-watchlist-app` 並 push 本專案檔案。
2. 進入 Repo **Settings → Pages → Build and deployment**：
   - **Source**：選擇 `Deploy from a branch`
   - **Branch**：選擇 `main` / `/ (root)`，按 **Save**。
3. 等待約 1 分鐘即可取得免費手機網址：`https://<你的GitHub帳號>.github.io/vcp-watchlist-app/`。

## 手機「加入主畫面」當 App 用
- **iPhone (Safari)**：打開網址 → 底部「分享」按鈕 → **加入主畫面**。
- **Android (Chrome)**：打開網址 → 右上角選單 → **加到主畫面 / 安裝應用程式**。
- 首次開啟點擊右上角 ⚙ 輸入 Alpaca Paper Key ID 與 Secret Key，日後即會每日自動同步 `VCP` 名單。
