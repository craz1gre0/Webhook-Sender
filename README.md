# Webhook Sender

Chrome / Microsoft Edge 擴充功能：按一下快捷鍵，把目前網頁的內容（選取的文字或整頁）以 JSON 傳送到你指定的 Webhook。

可直接送到 Discord、Slack、Google Chat（自動轉換格式），也適合搭配 n8n、Make、Zapier 或自架的 API 使用。每次傳送和測試都有完整紀錄，方便除錯。

## 快速開始

1. 下載：點上方綠色的 **Code** → **Download ZIP** 並解壓縮
2. 安裝：到 `chrome://extensions`（Edge 為 `edge://extensions`）開啟「開發人員模式」，載入解壓縮後的資料夾
3. 設定：點擴充功能圖示，填入 Webhook URL，按「儲存設定」並允許網域授權
4. 使用：在任何網頁按 `Ctrl+Shift+U`

詳細步驟見 [安裝說明](INSTALL.md)。

## 文件

- [安裝說明](INSTALL.md)：安裝、初次設定、權限、更新與移除
- [使用說明](USAGE.md)：快捷鍵、設定選項、資料格式、紀錄、常見問題

## 檔案結構

```
Webhook-Sender/
├── manifest.json   擴充功能設定
├── background.js   快捷鍵處理、讀取網頁、送出請求、測試
├── common.js       共用的預設值、URL 驗證、payload 格式、紀錄遮蔽
├── logger.js       紀錄寫入（只由 background.js 使用）
├── popup.html      設定視窗
├── popup.js        設定視窗邏輯
├── logs.html       紀錄頁
├── logs.js         紀錄頁邏輯
└── LICENSE         MIT 授權
```

修改程式碼後，到 `chrome://extensions`（Edge 為 `edge://extensions`）按擴充功能上的重新載入就會生效。

## 授權

[MIT License](LICENSE)。可以自由使用、修改、散布，包含商業用途，只需保留版權與授權聲明。
