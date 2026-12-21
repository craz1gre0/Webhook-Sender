# 安裝說明

## 系統需求

Chrome 或 Microsoft Edge 103 以上。兩者使用同一份檔案，不需要另外的版本。

## 下載

任選一種：

- **下載 ZIP**：在 [GitHub 頁面](https://github.com/craz1gre0/Webhook-Sender) 點綠色的 **Code** → **Download ZIP**，解壓縮到一個固定的位置（之後不要搬動或刪除，瀏覽器會從這個資料夾讀取）
- **Git**：`git clone https://github.com/craz1gre0/Webhook-Sender.git`

## 安裝步驟

### Chrome

1. 開啟 `chrome://extensions`
2. 打開右上角的「開發人員模式」
3. 點「載入未封裝項目」，選擇剛才下載的資料夾（裡面有 `manifest.json` 的那一層）
4. 點工具列的拼圖圖示，把 Webhook Sender 釘選到工具列，方便開啟設定

### Microsoft Edge

1. 開啟 `edge://extensions`
2. 打開左側選單的「開發人員模式」
3. 點「載入解壓縮」，選擇剛才下載的資料夾（裡面有 `manifest.json` 的那一層）
4. 點工具列的拼圖圖示，在 Webhook Sender 旁按眼睛圖示，讓它顯示在工具列

> Edge 每次啟動時可能會提示「關閉開發人員模式擴充功能」，選擇保留即可。

## 初次設定

1. 點工具列上的擴充功能圖示，打開設定視窗
2. 在 **Webhook URL** 填入接收資料的網址（必須是 `http://` 或 `https://` 開頭）
3. 按 **儲存設定**
4. 瀏覽器會詢問是否允許存取該 Webhook 的網域，請按 **允許**
5. 按 **測試**，確認 Webhook 有收到下面這筆資料：

```json
{
  "test": true,
  "message": "Webhook Sender 測試訊息",
  "timestamp": "2026-12-21T09:00:00.000Z"
}
```

看到「測試成功」就完成了。接下來的操作請看 [使用說明](USAGE.md)。

> - 授權視窗出現時，設定視窗可能會自動關閉。這是瀏覽器的行為，設定已經存好了，測試也會在背景繼續進行。重新打開設定視窗就能看到結果。
> - 第 4 步如果按了「拒絕」，伺服器若沒開 CORS，傳送會失敗。再按一次「儲存設定」就會重新詢問。
> - 測試失敗時，點設定視窗下方的「查看紀錄」，可以看到伺服器回傳的完整內容。

## 權限說明

| 權限 | 用途 |
| --- | --- |
| `activeTab` + `scripting` | 按下快捷鍵時，才讀取**目前這個分頁**的內容。不會在背景讀取任何網頁 |
| `storage` | 儲存設定和紀錄（只存在本機） |
| 網域存取（選用） | 只要求你填入的 Webhook 網域，用來送出請求 |

## 更新

下載新版 ZIP 覆蓋原本的資料夾，或在資料夾裡執行 `git pull` 後，到擴充功能頁面（Chrome 是 `chrome://extensions`，Edge 是 `edge://extensions`）按 Webhook Sender 上的重新載入。設定會保留。

更換 Webhook URL 到不同網域時，儲存時會再詢問一次網域授權。

## 移除

到擴充功能頁面，在 Webhook Sender 上按「移除」。設定、紀錄和授權會一起刪除。
