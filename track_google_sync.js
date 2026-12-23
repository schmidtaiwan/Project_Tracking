/* Google 登入 + Drive／Sheets 同步。帳號與共用根資料夾對齊 line-progress。 */
(function (global) {
  const cfg = global.GOOGLE_CONFIG || {};
  const SCOPES = "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile";
  const PAYLOAD_CHUNK = 45000;
  const state = {
    account: null,
    token: "",
    ready: false
  };
  let tokenClient = null;
  let tokenPending = null;
  let tokenRequestGen = 0;
  let tokenExpiresAt = 0;
  let cachedAppFolderId = "";
  let cachedIndexId = "";
  const folderIdByProject = Object.create(null);
  const sheetIdByProject = Object.create(null);

  function waitForGis() {
    if (global.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      const start = Date.now();
      const timer = setInterval(function () {
        if (global.google && google.accounts && google.accounts.oauth2) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() - start > 15000) {
          clearInterval(timer);
          reject(new Error("Google 登入模組載入失敗，請重新整理頁面。"));
        }
      }, 80);
    });
  }

  function gisErrorMessage(err) {
    const type = (err && (err.type || err.error)) || "";
    if (type === "popup_closed" || type === "popup_failed_to_open") {
      return "登入視窗被關閉或擋住。請允許彈出視窗後再按一次「登入 Google」。";
    }
    return (err && (err.message || err.type)) || "Google 登入失敗";
  }

  function settleTokenPending(gen, err, token) {
    if (!tokenPending || tokenPending.gen !== gen) return;
    const pending = tokenPending;
    tokenPending = null;
    clearTimeout(pending.timer);
    if (err) pending.reject(err);
    else pending.resolve(token);
  }

  function ensureInit() {
    const id = String(cfg.clientId || "").trim();
    if (!id) return Promise.reject(new Error("請先在 google_config.js 填入 Google 用戶端 ID"));
    if (state.ready && tokenClient) return Promise.resolve();
    return waitForGis().then(function () {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: id,
        scope: SCOPES,
        callback: function () {},
        error_callback: function (err) {
          const gen = tokenPending ? tokenPending.gen : 0;
          settleTokenPending(gen, new Error(gisErrorMessage(err)));
        }
      });
      state.ready = true;
    });
  }

  function requestToken(prompt, hintEmail) {
    return ensureInit().then(function () {
      const gen = ++tokenRequestGen;
      if (tokenPending) settleTokenPending(tokenPending.gen, new Error("superseded"));
      return new Promise(function (resolve, reject) {
        const timer = setTimeout(function () {
          settleTokenPending(gen, new Error("登入逾時。若沒看到 Google 視窗，請允許彈出視窗後再按一次「登入 Google」。"));
        }, 120000);
        tokenPending = { gen: gen, resolve: resolve, reject: reject, timer: timer };
        tokenClient.callback = function (resp) {
          if (!tokenPending || tokenPending.gen !== gen) return;
          if (resp && resp.error) {
            settleTokenPending(gen, new Error(resp.error_description || resp.error));
            return;
          }
          state.token = resp.access_token;
          const sec = Number(resp.expires_in) || 3600;
          tokenExpiresAt = Date.now() + Math.max(60, sec - 90) * 1000;
          settleTokenPending(gen, null, resp.access_token);
        };
        const req = { prompt: prompt || "" };
        if (hintEmail) req.hint = hintEmail;
        try {
          tokenClient.requestAccessToken(req);
        } catch (e) {
          settleTokenPending(gen, e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  }

  function accountEmail() {
    return String((state.account && (state.account.email || state.account.username)) || "").trim().toLowerCase();
  }

  function fetchUserEmail(token) {
    return fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: "Bearer " + token }
    }).then(function (r) {
      if (!r.ok) return { email: "Google 使用者", name: "" };
      return r.json();
    }).then(function (u) {
      state.account = { email: u.email || "Google 使用者", name: u.name || "", picture: u.picture || "", username: u.email || "" };
      return state.account;
    });
  }

  function login(opts) {
    opts = opts || {};
    const switchAccount = !!opts.switchAccount;
    state.token = "";
    tokenExpiresAt = 0;
    if (switchAccount) {
      cachedAppFolderId = "";
      cachedIndexId = "";
    }
    const prompt = switchAccount ? "select_account" : (opts.prompt != null ? opts.prompt : "");
    const hint = switchAccount ? "" : (opts.hint || accountEmail());
    return requestToken(prompt, hint).then(fetchUserEmail);
  }

  function logout() {
    const tok = state.token;
    state.account = null;
    state.token = "";
    tokenExpiresAt = 0;
    cachedAppFolderId = "";
    cachedIndexId = "";
    if (tok && global.google && google.accounts && google.accounts.oauth2) {
      google.accounts.oauth2.revoke(tok, function () {});
    }
    return Promise.resolve();
  }

  function ensureToken() {
    if (state.token && Date.now() < tokenExpiresAt) return Promise.resolve(state.token);
    return login({ hint: accountEmail() }).then(function () { return state.token; });
  }

  function apiFetch(url, opts) {
    opts = opts || {};
    return ensureToken().then(function (token) {
      const headers = Object.assign({ Authorization: "Bearer " + token }, opts.headers || {});
      return fetch(url, Object.assign({}, opts, { headers: headers })).then(function (res) {
        if (res.status !== 401) return res;
        state.token = "";
        tokenExpiresAt = 0;
        return login({ hint: accountEmail() }).then(function () {
          const retryHeaders = Object.assign({ Authorization: "Bearer " + state.token }, opts.headers || {});
          return fetch(url, Object.assign({}, opts, { headers: retryHeaders }));
        });
      });
    });
  }

  function readJson(res, label) {
    if (res.ok) return res.json();
    return res.text().then(function (t) {
      throw new Error((label || "Google API") + "失敗 " + res.status + " " + t);
    });
  }

  function q(s) {
    return String(s || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  function driveSearch(query) {
    const base = "https://www.googleapis.com/drive/v3/files?pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,mimeType,parents,createdTime,modifiedTime)&q=" + encodeURIComponent(query);
    function run(extra) {
      return apiFetch(base + extra).then(function (res) { return readJson(res, "搜尋雲端檔案"); }).then(function (data) {
        return data.files || [];
      });
    }
    return run("&corpora=allDrives").catch(function () { return run(""); });
  }

  function createDriveFile(meta) {
    return apiFetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(meta)
    }).then(function (res) { return readJson(res, "建立雲端檔案"); });
  }

  function sharedRootId() {
    return String(cfg.projectsRootId || "").trim();
  }

  function sanitizeName(name) {
    return String(name || "新專案").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "新專案";
  }

  function findChild(parentId, name, mimeType) {
    let query = "name = '" + q(name) + "' and '" + q(parentId) + "' in parents and trashed = false";
    if (mimeType) query += " and mimeType = '" + q(mimeType) + "'";
    return driveSearch(query).then(function (files) {
      const list = (files || []).slice().sort(function (a, b) {
        return String(a.createdTime || "").localeCompare(String(b.createdTime || ""));
      });
      return list[0] || null;
    });
  }

  function ensureFolder(parentId, name) {
    return findChild(parentId, name, "application/vnd.google-apps.folder").then(function (hit) {
      if (hit) return hit.id;
      return createDriveFile({
        name: name,
        mimeType: "application/vnd.google-apps.folder",
        parents: [parentId]
      }).then(function (f) { return f.id; });
    });
  }

  function ensureSpreadsheet(parentId, name) {
    return findChild(parentId, name, "application/vnd.google-apps.spreadsheet").then(function (hit) {
      if (hit) return hit.id;
      return createDriveFile({
        name: name,
        mimeType: "application/vnd.google-apps.spreadsheet",
        parents: [parentId]
      }).then(function (f) { return f.id; });
    });
  }

  function ensureAppFolderId() {
    if (cachedAppFolderId) return Promise.resolve(cachedAppFolderId);
    const root = sharedRootId();
    if (!root) return Promise.reject(new Error("尚未設定共用雲端資料夾"));
    return ensureFolder(root, cfg.appFolder || "專案追蹤").then(function (id) {
      cachedAppFolderId = id;
      return id;
    });
  }

  function sheetTitles(spreadsheetId) {
    return apiFetch("https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) + "?fields=sheets.properties").then(function (res) {
      return readJson(res, "讀取試算表");
    }).then(function (data) {
      return (data.sheets || []).map(function (s) { return s.properties && s.properties.title; }).filter(Boolean);
    });
  }

  function ensureSheets(spreadsheetId, titles) {
    return sheetTitles(spreadsheetId).then(function (have) {
      const missing = titles.filter(function (t) { return have.indexOf(t) < 0; });
      if (!missing.length) return spreadsheetId;
      return apiFetch("https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) + ":batchUpdate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requests: missing.map(function (title) {
            return { addSheet: { properties: { title: title } } };
          })
        })
      }).then(function (res) { return readJson(res, "新增工作表"); }).then(function () { return spreadsheetId; });
    });
  }

  function clearValues(spreadsheetId, range) {
    const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) +
      "/values/" + encodeURIComponent(range) + ":clear";
    return apiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    }).then(function (res) {
      if (res.status === 400 || res.status === 404) return {};
      return readJson(res, "清除試算表");
    });
  }

  function writeValues(spreadsheetId, range, values) {
    const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) +
      "/values/" + encodeURIComponent(range) + "?valueInputOption=RAW";
    return apiFetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ range: range, majorDimension: "ROWS", values: values })
    }).then(function (res) { return readJson(res, "寫入試算表"); });
  }

  function replaceValues(spreadsheetId, sheetName, values) {
    return clearValues(spreadsheetId, sheetName).then(function () {
      return writeValues(spreadsheetId, sheetName + "!A1", values);
    });
  }

  function quoteSheet(name) {
    return "'" + String(name || "").replace(/'/g, "''") + "'";
  }

  function readValues(spreadsheetId, range, strict) {
    const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId) +
      "/values/" + encodeURIComponent(range);
    return apiFetch(url).then(function (res) {
      if (!strict && (res.status === 400 || res.status === 404)) return [];
      return readJson(res, "讀取試算表");
    }).then(function (data) { return (data && data.values) || []; });
  }

  function chunkString(s, size) {
    const str = String(s || "");
    const out = [];
    for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
    return out.length ? out : [""];
  }

  function payloadToMeta(payload) {
    const chunks = chunkString(JSON.stringify(payload || {}), PAYLOAD_CHUNK);
    const rows = [["key", "value"], ["schema", "project-tracking-v1"], ["savedAt", (payload && payload.savedAt) || new Date().toISOString()], ["payloadChunks", String(chunks.length)]];
    chunks.forEach(function (c, i) { rows.push(["payload_" + i, c]); });
    return rows;
  }

  function metaToPayload(rows) {
    const map = {};
    (rows || []).forEach(function (r) {
      if (r && r[0]) map[r[0]] = r[1];
    });
    const n = Number(map.payloadChunks || 0);
    if (n > 0) {
      let raw = "";
      for (let i = 0; i < n; i++) raw += map["payload_" + i] || "";
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    if (map.payload) {
      try { return JSON.parse(map.payload); } catch (e) { return null; }
    }
    return null;
  }

  function formatSheetTime(raw) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return "";
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text)) return text.length === 16 ? text + ":00" : text;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const t = Date.parse(text);
    if (!isFinite(t)) return text;
    const parts = {};
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hour12: false
    }).formatToParts(new Date(t)).forEach(function (p) {
      if (p.type !== "literal") parts[p.type] = p.value;
    });
    let hh = parts.hour || "00";
    if (hh === "24") hh = "00";
    return parts.year + "-" + parts.month + "-" + parts.day + " " + hh + ":" + parts.minute + ":" + (parts.second || "00");
  }

  function trackRows(payload) {
    const seen = {};
    const tasks = [];
    ((payload && payload.equipment) || []).forEach(function (eq) {
      ((eq && eq.tasks) || (payload && payload.tasks) || []).forEach(function (t) {
        if (!t || !t.key || !t.name) return;
        if (!seen[t.key]) {
          seen[t.key] = { key: t.key, names: {} };
          tasks.push(seen[t.key]);
        }
        seen[t.key].names[t.name] = (seen[t.key].names[t.name] || 0) + 1;
      });
    });
    tasks.forEach(function (row) {
      const names = Object.keys(row.names).sort(function (a, b) { return row.names[b] - row.names[a]; });
      row.name = names[0] || row.key;
    });
    if (!tasks.length) ((payload && payload.tasks) || []).forEach(function (t) { if (t && t.key) tasks.push(t); });
    const header = ["段", "設備", "數量", "進度%"].concat(tasks.map(function (t) { return t.name; }));
    const rows = [header];
    ((payload && payload.equipment) || []).forEach(function (eq) {
      const own = {};
      ((eq && eq.tasks) || []).forEach(function (t) { if (t && t.key) own[t.key] = true; });
      let pct = "";
      if (eq && eq.pct != null && eq.pct !== "" && isFinite(Number(eq.pct))) {
        pct = String(Math.max(0, Math.min(100, Math.round(Number(eq.pct)))));
      } else {
        const ownTasks = (eq && eq.tasks) || [];
        const doneN = ownTasks.filter(function (t) { return eq.done && eq.done[t.key]; }).length;
        pct = ownTasks.length ? String(Math.round(doneN * 100 / ownTasks.length)) : "0";
      }
      const line = [eq.seg || "", eq.name || "", eq.qty || "", pct];
      tasks.forEach(function (t) {
        if (eq.tasks && !own[t.key]) line.push("");
        else line.push(eq.done && eq.done[t.key] ? "完成" : "未完成");
      });
      rows.push(line);
      (eq.units || []).forEach(function (unit, i) {
        const ownTasks = eq.tasks || [];
        const unitPct = unit.pct != null ? unit.pct : (ownTasks.length ? Math.round(ownTasks.filter(function (t) { return unit.done && unit.done[t.key]; }).length * 100 / ownTasks.length) : 0);
        rows.push([eq.seg || '', (eq.name || '') + ' 第 ' + (i + 1) + ' 台', '1', String(unitPct)].concat(tasks.map(function (t) {
          return own[t.key] ? (unit.done && unit.done[t.key] ? '完成' : '未完成') : '';
        })));
      });
    });
    return rows;
  }

  function issueRows(payload) {
    const rows = [["時間", "設備", "問題", "照片", "帳號", "狀態", "處理結果", "處理更新時間", "處理帳號"]];
    ((payload && payload.issueRecords) || []).forEach(function (r) {
      const photos = (r.photos || []).map(function (p) { return p.webViewLink || p.id || ""; }).join("\n");
      rows.push([formatSheetTime(r.at), r.eqLabel || "", r.text || "", photos, r.by || "", r.resolved === true ? "已解決" : "未解決", r.handlingResult || "", formatSheetTime(r.resolutionAt), r.resolutionBy || ""]);
    });
    return rows;
  }

  function progressRows(payload) {
    const rows = [["時間", "設備", "事項", "進度", "照片", "帳號"]];
    ((payload && payload.progressRecords) || []).forEach(function (r) {
      const photos = (r.photos || []).map(function (p) { return p.webViewLink || p.id || ""; }).join("\n");
      rows.push([formatSheetTime(r.at), r.eqLabel || "", r.taskName || "", r.text || "", photos, r.by || ""]);
    });
    return rows;
  }

  function ensureIndexId() {
    if (cachedIndexId) return Promise.resolve(cachedIndexId);
    const root = sharedRootId();
    return ensureSpreadsheet(root, cfg.indexSpreadsheetName || "專案追蹤_專案索引").then(function (id) {
      return ensureSheets(id, [cfg.indexSheetName || "projects"]).then(function () {
        cachedIndexId = id;
        return id;
      });
    });
  }

  function defaultProjects() {
    return [{ id: "vivo-r02", name: "VIVO R02" }];
  }

  function listProjects() {
    return ensureIndexId().then(function (id) {
      return readValues(id, (cfg.indexSheetName || "projects") + "!A:C");
    }).then(function (rows) {
      const list = [];
      (rows || []).slice(1).forEach(function (r) {
        if (r && (r[0] || r[1])) list.push({ id: r[0] || r[1], name: r[1] || r[0] });
      });
      if (list.length) return list;
      const seed = defaultProjects();
      return writeValues(cachedIndexId, (cfg.indexSheetName || "projects") + "!A1", [["id", "name", "updatedAt"]].concat(seed.map(function (p) {
        return [p.id, p.name, new Date().toISOString()];
      }))).then(function () { return seed; });
    });
  }

  function ensureProjectFolder(project) {
    const key = String((project && (project.id || project.name)) || "");
    if (folderIdByProject[key]) return Promise.resolve(folderIdByProject[key]);
    return ensureAppFolderId().then(function (appId) {
      return ensureFolder(appId, sanitizeName(project && project.name));
    }).then(function (id) {
      folderIdByProject[key] = id;
      return id;
    });
  }

  function ensureProjectSheet(project) {
    const key = String((project && (project.id || project.name)) || "");
    if (sheetIdByProject[key]) return Promise.resolve(sheetIdByProject[key]);
    return ensureProjectFolder(project).then(function (folderId) {
      return ensureSpreadsheet(folderId, sanitizeName(project && project.name) + "_專案追蹤");
    }).then(function (id) {
      return ensureSheets(id, [cfg.sheetMeta || "_meta", cfg.sheetTrack || "設備事項", cfg.sheetIssues || "問題記錄", cfg.sheetProgress || "進度記錄"]);
    }).then(function (id) {
      sheetIdByProject[key] = id;
      return id;
    });
  }

  function loadProject(project) {
    return ensureProjectSheet(project).then(function (id) {
      return readValues(id, quoteSheet(cfg.sheetMeta || "_meta") + "!A:B");
    }).then(metaToPayload);
  }

  function saveProject(project, payload) {
    const body = Object.assign({}, payload, { savedAt: new Date().toISOString() });
    return ensureProjectSheet(project).then(function (id) {
      return replaceValues(id, cfg.sheetMeta || "_meta", payloadToMeta(body)).then(function () {
        return replaceValues(id, cfg.sheetTrack || "設備事項", trackRows(body));
      }).then(function () {
        return replaceValues(id, cfg.sheetIssues || "問題記錄", issueRows(body));
      }).then(function () {
        return replaceValues(id, cfg.sheetProgress || "進度記錄", progressRows(body));
      }).then(function () { return body; });
    });
  }

  function ensurePhotosFolder(project) {
    return ensureProjectFolder(project).then(function (folderId) {
      return ensureFolder(folderId, cfg.photosFolder || "photos");
    });
  }

  function guessMime(file) {
    if (file && file.type) return file.type;
    const n = String((file && file.name) || "").toLowerCase();
    if (/\.png$/.test(n)) return "image/png";
    if (/\.webp$/.test(n)) return "image/webp";
    if (/\.webm$/.test(n)) return "audio/webm";
    if (/\.m4a$/.test(n) || /\.mp4$/.test(n)) return "audio/mp4";
    if (/\.ogg$/.test(n)) return "audio/ogg";
    if (/\.wav$/.test(n)) return "audio/wav";
    return "image/jpeg";
  }

  function uploadPhoto(project, file, label) {
    if (!file) return Promise.reject(new Error("未選擇檔案"));
    const mime = guessMime(file);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const base = String(file.name || "photo.jpg").replace(/[\\/:*?"<>|]/g, "_");
    const prefix = label ? String(label).replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) + "_" : "";
    const name = prefix + stamp + "_" + base;
    return ensurePhotosFolder(project).then(function (folderId) {
      const meta = { name: name, mimeType: mime, parents: [folderId] };
      const boundary = "----track" + String(Date.now()) + Math.random().toString(16).slice(2);
      return file.arrayBuffer().then(function (buf) {
        const metaPart = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(meta) + "\r\n";
        const binHead = "--" + boundary + "\r\nContent-Type: " + mime + "\r\n\r\n";
        const tail = "\r\n--" + boundary + "--";
        const head = new TextEncoder().encode(metaPart + binHead);
        const end = new TextEncoder().encode(tail);
        const body = new Uint8Array(head.length + buf.byteLength + end.length);
        body.set(head, 0);
        body.set(new Uint8Array(buf), head.length);
        body.set(end, head.length + buf.byteLength);
        return apiFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,webViewLink", {
          method: "POST",
          headers: { "Content-Type": "multipart/related; boundary=" + boundary },
          body: body
        }).then(function (res) { return readJson(res, "上傳照片"); }).then(function (f) {
          return {
            id: f.id,
            name: f.name || name,
            webViewLink: f.webViewLink || ("https://drive.google.com/file/d/" + f.id + "/view")
          };
        });
      });
    });
  }

  function fetchStorageQuota() {
    return apiFetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota').then(function (res) {
      return readJson(res, '讀取雲端容量');
    }).then(function (data) {
      const q = data.storageQuota;
      if (!q || q.usage == null) throw new Error('無法取得雲端容量');
      const usage = Number(q.usage);
      const limit = q.limit == null ? null : Number(q.limit);
      if (!Number.isFinite(usage) || usage < 0 || (limit !== null && (!Number.isFinite(limit) || limit < 0))) throw new Error('雲端容量資料不完整');
      return { usageBytes: usage, limitBytes: limit };
    });
  }

  function downloadPhotoBlob(fileId) {
    return apiFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media&supportsAllDrives=true").then(function (res) {
      if (!res.ok) return res.text().then(function (t) { throw new Error("下載照片失敗 " + res.status + " " + t); });
      return res.blob();
    });
  }

  function downloadJsonFile(fileId) {
    return apiFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media&supportsAllDrives=true").then(function (res) {
      if (!res.ok) return res.text().then(function (t) { throw new Error("讀取雲端 JSON 失敗 " + res.status + " " + t); });
      return res.json();
    });
  }

  function readLineIndexProject() {
    const root = sharedRootId();
    return findChild(root, "架線進度_專案索引", "application/vnd.google-apps.spreadsheet").then(function (index) {
      if (!index) return null;
      return readValues(index.id, quoteSheet("projects") + "!A:I", true).then(function (rows) {
        let hit = null;
        (rows || []).slice(1).forEach(function (r) {
          const id = String((r && r[1]) || "").trim();
          const name = String((r && r[2]) || "").trim();
          if (id === "vivo-r02" || name === "VIVO R02") {
            hit = {
              spreadsheetId: String((r && r[4]) || "").trim(),
              folderId: String((r && r[5]) || "").trim()
            };
          }
        });
        return hit;
      });
    }).catch(function () { return null; });
  }

  function resolveLineProgressSource() {
    const root = sharedRootId();
    if (!root) return Promise.reject(new Error("尚未設定共用雲端資料夾"));
    return readLineIndexProject().then(function (indexed) {
      if (indexed && indexed.spreadsheetId) return indexed;
      return findChild(root, "VIVO R02", "application/vnd.google-apps.folder").then(function (folder) {
        if (!folder) throw new Error("找不到專案管家的 VIVO R02 資料夾");
        return findChild(folder.id, "VIVO R02_架線進度", "application/vnd.google-apps.spreadsheet").then(function (sheet) {
          if (!sheet) throw new Error("找不到 VIVO R02_架線進度");
          return { spreadsheetId: sheet.id, folderId: folder.id };
        });
      });
    });
  }

  function issuesFromPayload(payload) {
    if (!payload || typeof payload !== "object") return null;
    return Array.isArray(payload.issueRecords) ? payload.issueRecords : null;
  }

  function isR02Project(id, name) {
    const label = String(name || "").replace(/\s+/g, "").toUpperCase();
    return label === "VIVOR02" || label.indexOf("VIVO") >= 0 && label.indexOf("R02") >= 0;
  }

  function readIssuesFromSpreadsheet(spreadsheetId) {
    if (!spreadsheetId) return Promise.resolve(null);
    return readValues(spreadsheetId, quoteSheet("_meta") + "!A:B", true).then(function (rows) {
      return issuesFromPayload(metaToPayload(rows));
    }).catch(function () { return null; });
  }

  function readIssuesFromFolderJson(folderId) {
    if (!folderId) return Promise.resolve(null);
    return findChild(folderId, "line_data.json").then(function (file) {
      if (!file) return null;
      return downloadJsonFile(file.id).then(issuesFromPayload).catch(function () { return null; });
    }).catch(function () { return null; });
  }

  function collectLineSources() {
    const root = sharedRootId();
    if (!root) return Promise.reject(new Error("尚未設定共用雲端資料夾"));
    const sources = [];
    function add(spreadsheetId, folderId) {
      if (!spreadsheetId && !folderId) return;
      const key = (spreadsheetId || "") + "|" + (folderId || "");
      if (sources.some(function (s) { return s.key === key; })) return;
      sources.push({ key: key, spreadsheetId: spreadsheetId || "", folderId: folderId || "" });
    }
    return findChild(root, "架線進度_專案索引", "application/vnd.google-apps.spreadsheet").then(function (index) {
      if (!index) return null;
      return readValues(index.id, quoteSheet("projects") + "!A:I", true);
    }).catch(function () { return []; }).then(function (rows) {
      (rows || []).slice(1).forEach(function (r) {
        const id = String((r && r[1]) || "").trim();
        const name = String((r && r[2]) || "").trim();
        if (!isR02Project(id, name)) return;
        add(String((r && r[4]) || "").trim(), String((r && r[5]) || "").trim());
      });
      return findChild(root, "VIVO R02", "application/vnd.google-apps.folder");
    }).then(function (folder) {
      if (!folder) return sources;
      add("", folder.id);
      return driveSearch("'" + q(folder.id) + "' in parents and trashed = false and mimeType = 'application/vnd.google-apps.spreadsheet'").then(function (files) {
        (files || []).forEach(function (file) {
          if (String(file.name || "").indexOf("架線進度") >= 0) add(file.id, folder.id);
        });
        return sources;
      });
    });
  }

  function loadLineProgressIssues() {
    return collectLineSources().then(function (sources) {
      if (!sources.length) throw new Error("找不到專案管家的 VIVO R02");
      return sources.reduce(function (chain, src) {
        return chain.then(function (best) {
          return readIssuesFromSpreadsheet(src.spreadsheetId).then(function (fromSheet) {
            const sheetBest = (fromSheet && fromSheet.length > best.length) ? fromSheet : best;
            if (fromSheet && fromSheet.length) return sheetBest;
            return readIssuesFromFolderJson(src.folderId).then(function (fromJson) {
              return (fromJson && fromJson.length > sheetBest.length) ? fromJson : sheetBest;
            });
          });
        });
      }, Promise.resolve([])).then(function (records) {
        return records;
      });
    });
  }

  function copyDrivePhoto(fileId, folderId, name) {
    return apiFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "/copy?supportsAllDrives=true&fields=id,name,webViewLink", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, parents: [folderId] })
    }).then(function (res) { return readJson(res, "複製照片"); });
  }

  function uploadBlobToFolder(folderId, blob, name) {
    const mime = (blob && blob.type) || "image/jpeg";
    const meta = { name: name, mimeType: mime, parents: [folderId] };
    const boundary = "----track" + String(Date.now()) + Math.random().toString(16).slice(2);
    return blob.arrayBuffer().then(function (buf) {
      const metaPart = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(meta) + "\r\n";
      const binHead = "--" + boundary + "\r\nContent-Type: " + mime + "\r\n\r\n";
      const tail = "\r\n--" + boundary + "--";
      const head = new TextEncoder().encode(metaPart + binHead);
      const end = new TextEncoder().encode(tail);
      const body = new Uint8Array(head.length + buf.byteLength + end.length);
      body.set(head, 0);
      body.set(new Uint8Array(buf), head.length);
      body.set(end, head.length + buf.byteLength);
      return apiFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,webViewLink", {
        method: "POST",
        headers: { "Content-Type": "multipart/related; boundary=" + boundary },
        body: body
      }).then(function (res) { return readJson(res, "上傳照片"); });
    });
  }

  function photoAlreadyCopied(existingPhotos, sourceId) {
    return (existingPhotos || []).some(function (p) {
      return p && p.sourceId === sourceId && p.id && p.id !== sourceId;
    });
  }

  function copyIssuePhoto(photo, folderId, name, existingPhotos) {
    if (!photo || !photo.id) return Promise.resolve(null);
    const kept = (existingPhotos || []).find(function (p) {
      return p && p.sourceId === photo.id && p.id && p.id !== photo.id;
    });
    if (kept) return Promise.resolve(kept);
    return copyDrivePhoto(photo.id, folderId, name).then(function (file) {
      return {
        id: file.id,
        name: file.name || name,
        webViewLink: file.webViewLink || ("https://drive.google.com/file/d/" + file.id + "/view"),
        sourceId: photo.id
      };
    }).catch(function () {
      return downloadPhotoBlob(photo.id).then(function (blob) {
        return uploadBlobToFolder(folderId, blob, name).then(function (file) {
          return {
            id: file.id,
            name: file.name || name,
            webViewLink: file.webViewLink || ("https://drive.google.com/file/d/" + file.id + "/view"),
            sourceId: photo.id
          };
        });
      });
    }).catch(function () {
      return {
        id: photo.id,
        name: photo.name || name,
        webViewLink: photo.webViewLink || ("https://drive.google.com/file/d/" + photo.id + "/view"),
        sourceId: photo.id
      };
    });
  }

  function importLineIssues(project, existingRecords) {
    return loadLineProgressIssues().then(function (records) {
      return (records || []).map(function (rec, recIndex) {
        if (!rec) return null;
        const sourceId = String(rec.id || ("row-" + recIndex + "-" + String(rec.at || "")));
        return {
          id: sourceId,
          at: rec.at || "",
          eqKey: rec.eqKey || "",
          eqLabel: rec.eqLabel || "",
          text: rec.text || "",
          photos: Array.isArray(rec.photos) ? rec.photos : [],
          by: rec.by || ""
        };
      }).filter(Boolean);
    });
  }

  function copyLineIssuePhotos(project, records) {
    const existing = Array.isArray(records) ? records : [];
    return ensurePhotosFolder(project).then(function (folderId) {
      return existing.reduce(function (chain, rec) {
        return chain.then(function (out) {
          if (!rec) return out;
          const photos = Array.isArray(rec.photos) ? rec.photos : [];
          const needsCopy = photos.some(function (photo) {
            return photo && photo.id && !(photo.sourceId && photo.id !== photo.sourceId);
          });
          if (!needsCopy) {
            out.push(rec);
            return out;
          }
          const sourceId = String(rec.id || "issue").replace(/^lp-/, "");
          return photos.reduce(function (photoChain, photo, index) {
            return photoChain.then(function (copied) {
              const name = "line_" + sourceId.replace(/[^\w.-]+/g, "_").slice(0, 40) + "_" + (index + 1) + ".jpg";
              const sourcePhoto = photo && photo.sourceId ? { id: photo.sourceId, name: photo.name, webViewLink: photo.webViewLink } : photo;
              return copyIssuePhoto(sourcePhoto, folderId, name, photos).then(function (file) {
                if (file) copied.push(file);
                return copied;
              });
            });
          }, Promise.resolve([])).then(function (copiedPhotos) {
            out.push(Object.assign({}, rec, { photos: copiedPhotos }));
            return out;
          });
        });
      }, Promise.resolve([]));
    });
  }

  global.TrackCloud = {
    state: state,
    login: login,
    logout: logout,
    accountEmail: accountEmail,
    account: function () { return state.account; },
    listProjects: listProjects,
    loadProject: loadProject,
    saveProject: saveProject,
    uploadPhoto: uploadPhoto,
    fetchStorageQuota: fetchStorageQuota,
    downloadPhotoBlob: downloadPhotoBlob,
    importLineIssues: importLineIssues,
    copyLineIssuePhotos: copyLineIssuePhotos
  };
})(window);
