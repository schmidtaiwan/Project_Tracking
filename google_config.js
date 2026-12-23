/* Google Cloud OAuth 用戶端（與 line-progress 同一組）
 *
 * 登入帳號、共用雲端硬碟根資料夾與 line-progress 相同。
 * 本專案資料寫入共用根下的「專案追蹤」子資料夾，不覆寫架線進度試算表。
 *
 *   {共用根}/專案追蹤_專案索引
 *   {共用根}/專案追蹤/{專案名稱}/{專案}_專案追蹤
 *   {共用根}/專案追蹤/{專案名稱}/photos/
 *
 * 若登入失敗，請在 GCP OAuth「已授權的 JavaScript 來源」加上本站網址。
 */
window.GOOGLE_CONFIG = {
  clientId: "90391506221-41kb4us4hsuq7go94udf3o17hr2f9uoh.apps.googleusercontent.com",
  projectsRoot: "網頁專案使用",
  projectsRootId: "1kXxR9OFtjchcNzl-3mDEPcOeZAitAtAd",
  appFolder: "專案追蹤",
  indexSpreadsheetName: "專案追蹤_專案索引",
  indexSheetName: "projects",
  sheetMeta: "_meta",
  sheetTrack: "設備事項",
  sheetIssues: "問題記錄",
  sheetProgress: "進度記錄",
  photosFolder: "photos",
  storageMode: "sheets"
};
