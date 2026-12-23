# 專案追蹤

手機網頁：追蹤 R02 各設備的機構調校、動作測試、ATS測試、產品測試，並上傳問題記錄與照片。

- Repo：https://github.com/schmidtaiwan/Project_Tracking
- 線上：https://schmidtaiwan.github.io/Project_Tracking/
- 登入與雲端儲存方式對齊 [line-progress](https://github.com/schmidtaiwan/line-progress)：Google 登入、共用雲端硬碟、Google 試算表。
- 頁首顯示「版次 N (日期)」。線上有較新 `version.json` 時會跳出更新通知。

## 本機開啟

用瀏覽器開 `index.html` 前，請先以本機伺服器提供檔案，例如：

```
python -m http.server 8080
```

再開 `http://127.0.0.1:8080/`。

## Google 登入

沿用 line-progress 的 OAuth 用戶端與共用資料夾「網頁專案使用」。若新網址無法登入，到 Google Cloud 把該網址加進「已授權的 JavaScript 來源」。

## 資料儲存

登入只載入「專案追蹤」自己的資料，不再同步專案管家的問題或照片；先前已複製的資料持續保留。
問題、進度與處理結果存於「網頁專案使用／專案追蹤／{專案名稱}／{專案名稱}_專案追蹤」試算表；照片、錄音與設備圖示存於同一專案下的 `photos` 資料夾。

## 工作報告資料匯出

在 VIVO R02 右側點選「進度列表」圖示，可查看段別、設備、工作項目與單台完成狀態，以及全部問題、處理結果和進度記錄。
點選「匯出報告 Markdown」或「匯出完整資料 JSON」下載目前資料，再將檔案交給 Codex 整理工作報告。附件以 Drive 連結提供，未包含照片或錄音原始檔；匯出資料請勿提交 Git。
