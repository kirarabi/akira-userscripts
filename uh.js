// ==UserScript==
// @name         E-Hentai / ExHentai & Koakuma Archiver + NDJSON Sync
// @namespace    https://github.com/nagefurin
// @version      2.4.0
// @description  Hover & detail popup for E-Hentai/ExHentai and Koakuma.moe with Original/1280x/Optimized/Torrent downloads, GP & +10kGP market auto-buy, cross-site title/author search (E-H, ExH, Koakuma, Chaika), downloaded cover blur, star bookmarks, and GitHub NDJSON sync.
// @author       nagefurin
// @match        https://e-hentai.org/*
// @match        https://exhentai.org/*
// @match        https://koakuma.moe/*
// @connect      e-hentai.org
// @connect      exhentai.org
// @connect      koakuma.moe
// @connect      hath.network
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// @connect      *
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // User Configuration (Edit GITHUB_TOKEN / DEFAULT_GITHUB_REPO inside script)
  // =========================================================================
  const GITHUB_TOKEN = '';
  // Optional: set "owner/repo" here so newly opened browsers auto-pull without opening Settings first
  const DEFAULT_GITHUB_REPO = '';

  const IS_KOAKUMA = /(^|\.)koakuma\.moe$/i.test(window.location.hostname);

  const LEDGER_STORAGE_KEY = 'eh_kk_download_ledger_v1';
  const BOOKMARKS_STORAGE_KEY = 'eh_kk_bookmarks_ledger_v1';
  const SYNC_CFG_STORAGE_KEY = 'eh_kk_github_sync_cfg_v1';
  const SYNC_META_STORAGE_KEY = 'eh_kk_github_sync_meta_v1';
  const SESSION_PULL_FLAG_KEY = 'eh_kk_browser_session_pulled_v1';
  const FOCUS_PULL_COOLDOWN_MS = 30 * 1000;
  const AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000;

  // =========================================================================
  // General Utilities
  // =========================================================================
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nowSec = () => Math.floor(Date.now() / 1000);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function triggerBrowserDownloadForIDM(url, filename = '') {
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    if (filename) {
      a.download = filename;
    }
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
      } catch {
        // Ignore
      }
    }, 1500);
  }

  function parseAuthorFromTitle(title) {
    if (!title) return '';
    // Strip leading event tag like (C105) or (COMIC1☆25) before the circle/artist bracket
    const cleaned = title.replace(/^\s*\([^)]+\)\s*/, '').trim();
    const bracketMatch = cleaned.match(/^\[([^\]]+)\]/);
    if (!bracketMatch) return '';

    const inside = bracketMatch[1].trim();
    // Format: [Circle (Artist)] -> prefer Artist
    const artistInParens = inside.match(/\(([^)]+)\)\s*$/);
    if (artistInParens && artistInParens[1].trim()) {
      return artistInParens[1].trim();
    }
    return inside;
  }

  function normalizeTitleForMatch(title) {
    if (!title) return '';
    let s = String(title).normalize('NFKC');
    s = s
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\{[^}]*\}/g, ' ')
      .replace(/【[^】]*】/g, ' ')
      .replace(/〔[^〕]*〕/g, ' ');
    s = s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    return s;
  }

  function createCoverBadgeStack(stackClass, dlClass, bmClass) {
    const stackEl = document.createElement('div');
    stackEl.className = stackClass;

    const dlBadgeEl = document.createElement('span');
    dlBadgeEl.className = dlClass;

    const bmBadgeEl = document.createElement('span');
    bmBadgeEl.className = bmClass;

    stackEl.appendChild(dlBadgeEl);
    stackEl.appendChild(bmBadgeEl);
    return { stackEl, dlBadgeEl, bmBadgeEl };
  }

  // =========================================================================
  // Download & Bookmark NDJSON Ledgers
  // =========================================================================
  const ledgerChangeListeners = new Set();
  let syncInFlight = null;
  let debouncedPushTimer = null;

  function notifyLedgerListeners() {
    for (const fn of ledgerChangeListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors
      }
    }
  }

  function subscribeLedgerChanges(fn) {
    if (typeof fn === 'function') {
      ledgerChangeListeners.add(fn);
    }
  }

  function hasDownloadedFormats(entry) {
    return Boolean(
      entry &&
        entry.dl &&
        typeof entry.dl === 'object' &&
        Object.keys(entry.dl).length > 0
    );
  }

  function isBookmarkActive(entry) {
    return Boolean(entry && Number(entry.bm) === 1);
  }

  const FORMAT_LABELS = {
    org: 'ORG',
    '1280x': '1280x',
    torrent: 'TOR',
    koakuma_org: 'KK-ORG',
    koakuma_opt: 'KK-OPT',
    manual: 'DL',
  };

  function formatDownloadBadgeText(entry) {
    if (!hasDownloadedFormats(entry)) return '';
    const keys = Object.keys(entry.dl);
    if (keys.length === 1) {
      return `✓ ${FORMAT_LABELS[keys[0]] || 'DL'}`;
    }
    return `✓ ${keys.length}x DL`;
  }

  function formatDownloadSummary(entry) {
    if (!hasDownloadedFormats(entry)) return 'Not downloaded';
    const parts = Object.entries(entry.dl).map(([fmt, ts]) => {
      const label = FORMAT_LABELS[fmt] || fmt;
      const dateStr = ts ? new Date(ts * 1000).toLocaleDateString() : '';
      return dateStr ? `${label} (${dateStr})` : label;
    });
    return `Downloaded: ${parts.join(', ')}`;
  }

  function parseHistoryNdjsonText(text) {
    const map = new Map();
    if (!text) return map;

    const lines = String(text).split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== 'object' || !obj.k) continue;
        const normalized = {
          k: String(obj.k),
          s: obj.s || String(obj.k).split(':')[0] || 'eh',
          id: obj.id || String(obj.k).split(':').slice(1).join(':') || '',
          t: obj.t || '',
          tj: obj.tj || null,
          nt: obj.nt || normalizeTitleForMatch(obj.t || ''),
          ntj: obj.ntj || (obj.tj ? normalizeTitleForMatch(obj.tj) : null),
          a: obj.a || null,
          dl: obj.dl && typeof obj.dl === 'object' ? { ...obj.dl } : {},
          u: Number(obj.u) || 0,
        };
        map.set(normalized.k, mergeLedgerEntries(map.get(normalized.k), normalized));
      } catch {
        // Skip malformed lines
      }
    }
    return map;
  }

  function parseBookmarksNdjsonText(text) {
    const map = new Map();
    if (!text) return map;

    const lines = String(text).split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== 'object' || !obj.k) continue;
        const active = Number(obj.bm) === 1;
        const normalized = {
          k: String(obj.k),
          s: obj.s || String(obj.k).split(':')[0] || 'eh',
          id: obj.id || String(obj.k).split(':').slice(1).join(':') || '',
          url: obj.url || '',
          t: obj.t || '',
          tj: obj.tj || null,
          nt: obj.nt || normalizeTitleForMatch(obj.t || ''),
          ntj: obj.ntj || (obj.tj ? normalizeTitleForMatch(obj.tj) : null),
          a: obj.a || null,
          bm: active ? 1 : 0,
          bAt: active ? Number(obj.bAt) || Number(obj.u) || 0 : null,
          u: Number(obj.u) || 0,
        };
        map.set(normalized.k, mergeBookmarkEntries(map.get(normalized.k), normalized));
      } catch {
        // Skip malformed lines
      }
    }
    return map;
  }

  function serializeMapToNdjson(map) {
    const keys = Array.from(map.keys()).sort();
    return keys.map((k) => JSON.stringify(map.get(k))).join('\n');
  }

  let ledgerMap = parseHistoryNdjsonText(GM_getValue(LEDGER_STORAGE_KEY, ''));
  let bookmarkMap = parseBookmarksNdjsonText(GM_getValue(BOOKMARKS_STORAGE_KEY, ''));

  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(LEDGER_STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
      if (!remote) return;
      ledgerMap = parseHistoryNdjsonText(newVal || '');
      notifyLedgerListeners();
    });

    GM_addValueChangeListener(BOOKMARKS_STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
      if (!remote) return;
      bookmarkMap = parseBookmarksNdjsonText(newVal || '');
      notifyLedgerListeners();
    });
  }

  function saveLedgerToStorage(shouldPush = true) {
    GM_setValue(LEDGER_STORAGE_KEY, serializeMapToNdjson(ledgerMap));
    notifyLedgerListeners();
    if (shouldPush) {
      scheduleGitHubPush();
    }
  }

  function saveBookmarksToStorage(shouldPush = true) {
    GM_setValue(BOOKMARKS_STORAGE_KEY, serializeMapToNdjson(bookmarkMap));
    notifyLedgerListeners();
    if (shouldPush) {
      scheduleGitHubPush();
    }
  }

  function findLedgerMatch({ site, id, title = '', titleJp = '' }) {
    if (site && id) {
      const directKey = `${site}:${id}`;
      const direct = ledgerMap.get(directKey);
      if (hasDownloadedFormats(direct)) {
        return { key: directKey, entry: direct };
      }
    }

    const qNt = normalizeTitleForMatch(title);
    const qNtj = normalizeTitleForMatch(titleJp);
    if (!qNt && !qNtj) return null;

    for (const [key, entry] of ledgerMap.entries()) {
      if (!hasDownloadedFormats(entry)) continue;
      if (qNt && (entry.nt === qNt || entry.ntj === qNt)) {
        return { key, entry };
      }
      if (qNtj && (entry.ntj === qNtj || entry.nt === qNtj)) {
        return { key, entry };
      }
    }
    return null;
  }

  function findBookmarkMatch({ site, id, title = '', titleJp = '' }) {
    if (site && id) {
      const directKey = `${site}:${id}`;
      const direct = bookmarkMap.get(directKey);
      if (isBookmarkActive(direct)) {
        return { key: directKey, entry: direct };
      }
    }

    const qNt = normalizeTitleForMatch(title);
    const qNtj = normalizeTitleForMatch(titleJp);
    if (!qNt && !qNtj) return null;

    for (const [key, entry] of bookmarkMap.entries()) {
      if (!isBookmarkActive(entry)) continue;
      if (qNt && (entry.nt === qNt || entry.ntj === qNt)) {
        return { key, entry };
      }
      if (qNtj && (entry.ntj === qNtj || entry.nt === qNtj)) {
        return { key, entry };
      }
    }
    return null;
  }

  function recordDownloadInLedger({
    site,
    id,
    title,
    titleJp = null,
    author = null,
    formatKey = 'manual',
  }) {
    const ts = nowSec();
    const key = `${site}:${id}`;
    const existing = ledgerMap.get(key);
    const bestTitle = title || existing?.t || '';
    const bestTitleJp = titleJp || existing?.tj || null;

    const nextDl = { ...(existing?.dl || {}) };
    if (!nextDl[formatKey]) {
      nextDl[formatKey] = ts;
    }

    ledgerMap.set(key, {
      k: key,
      s: site,
      id: String(id),
      t: bestTitle,
      tj: bestTitleJp,
      nt: normalizeTitleForMatch(bestTitle) || existing?.nt || '',
      ntj: bestTitleJp ? normalizeTitleForMatch(bestTitleJp) : existing?.ntj || null,
      a: author || existing?.a || null,
      dl: nextDl,
      u: ts,
    });

    saveLedgerToStorage(true);

    let bookmarkChanged = false;
    const directBm = bookmarkMap.get(key);
    if (isBookmarkActive(directBm)) {
      bookmarkMap.set(key, { ...directBm, bm: 0, bAt: null, u: ts });
      bookmarkChanged = true;
    }

    const matchedBm = findBookmarkMatch({ site, id, title: bestTitle, titleJp: bestTitleJp || '' });
    if (matchedBm && isBookmarkActive(matchedBm.entry)) {
      bookmarkMap.set(matchedBm.key, { ...matchedBm.entry, bm: 0, bAt: null, u: ts });
      bookmarkChanged = true;
    }

    if (bookmarkChanged) {
      saveBookmarksToStorage(true);
    }
  }

  function toggleBookmarkInLedger({
    site,
    id,
    url,
    title,
    titleJp = null,
    author = null,
  }) {
    const ts = nowSec();
    const existingMatch = findBookmarkMatch({
      site,
      id,
      title,
      titleJp: titleJp || '',
    });

    if (existingMatch) {
      bookmarkMap.set(existingMatch.key, {
        ...existingMatch.entry,
        bm: 0,
        bAt: null,
        u: ts,
      });
      saveBookmarksToStorage(true);
      return false;
    }

    const key = `${site}:${id}`;
    const prev = bookmarkMap.get(key);
    const bestTitle = title || prev?.t || '';
    const bestTitleJp = titleJp || prev?.tj || null;

    bookmarkMap.set(key, {
      k: key,
      s: site,
      id: String(id),
      url: url || prev?.url || '',
      t: bestTitle,
      tj: bestTitleJp,
      nt: normalizeTitleForMatch(bestTitle) || prev?.nt || '',
      ntj: bestTitleJp ? normalizeTitleForMatch(bestTitleJp) : prev?.ntj || null,
      a: author || prev?.a || null,
      bm: 1,
      bAt: ts,
      u: ts,
    });

    saveBookmarksToStorage(true);
    return true;
  }

  function removeBookmarkFromLedger({ site, id, title = '', titleJp = null }) {
    const ts = nowSec();
    let changed = false;

    const directKey = `${site}:${id}`;
    const direct = bookmarkMap.get(directKey);
    if (isBookmarkActive(direct)) {
      bookmarkMap.set(directKey, { ...direct, bm: 0, bAt: null, u: ts });
      changed = true;
    }

    const matched = findBookmarkMatch({ site, id, title, titleJp: titleJp || '' });
    if (matched && isBookmarkActive(matched.entry)) {
      bookmarkMap.set(matched.key, { ...matched.entry, bm: 0, bAt: null, u: ts });
      changed = true;
    }

    if (changed) {
      saveBookmarksToStorage(true);
    }
  }

  function passivelyEnrichJapaneseTitle(title, titleJp) {
    if (!title || !titleJp) return;
    const qNt = normalizeTitleForMatch(title);
    const qNtj = normalizeTitleForMatch(titleJp);
    if (!qNt || !qNtj) return;

    let ledgerUpdated = false;
    for (const [key, entry] of ledgerMap.entries()) {
      if (entry.nt === qNt && (!entry.tj || !entry.ntj)) {
        ledgerMap.set(key, { ...entry, tj: titleJp, ntj: qNtj });
        ledgerUpdated = true;
      }
    }
    if (ledgerUpdated) {
      GM_setValue(LEDGER_STORAGE_KEY, serializeMapToNdjson(ledgerMap));
    }

    let bmUpdated = false;
    for (const [key, entry] of bookmarkMap.entries()) {
      if (entry.nt === qNt && (!entry.tj || !entry.ntj)) {
        bookmarkMap.set(key, { ...entry, tj: titleJp, ntj: qNtj });
        bmUpdated = true;
      }
    }
    if (bmUpdated) {
      GM_setValue(BOOKMARKS_STORAGE_KEY, serializeMapToNdjson(bookmarkMap));
    }
  }

  function mergeLedgerEntries(localEntry, remoteEntry) {
    if (!localEntry) return { ...remoteEntry, dl: { ...(remoteEntry.dl || {}) } };
    if (!remoteEntry) return { ...localEntry, dl: { ...(localEntry.dl || {}) } };

    const mergedDl = { ...(remoteEntry.dl || {}) };
    for (const [fmt, ts] of Object.entries(localEntry.dl || {})) {
      if (!mergedDl[fmt] || ts < mergedDl[fmt]) {
        mergedDl[fmt] = ts;
      }
    }

    const bestTitle = localEntry.t || remoteEntry.t || '';
    const bestTitleJp = localEntry.tj || remoteEntry.tj || null;

    return {
      k: localEntry.k,
      s: localEntry.s || remoteEntry.s,
      id: localEntry.id || remoteEntry.id,
      t: bestTitle,
      tj: bestTitleJp,
      nt: localEntry.nt || remoteEntry.nt || normalizeTitleForMatch(bestTitle),
      ntj:
        localEntry.ntj ||
        remoteEntry.ntj ||
        (bestTitleJp ? normalizeTitleForMatch(bestTitleJp) : null),
      a: localEntry.a || remoteEntry.a || null,
      dl: mergedDl,
      u: Math.max(localEntry.u || 0, remoteEntry.u || 0),
    };
  }

  function mergeBookmarkEntries(localEntry, remoteEntry) {
    if (!localEntry) return { ...remoteEntry };
    if (!remoteEntry) return { ...localEntry };

    const newer = (localEntry.u || 0) >= (remoteEntry.u || 0) ? localEntry : remoteEntry;
    const older = newer === localEntry ? remoteEntry : localEntry;

    const bestTitle = newer.t || older.t || '';
    const bestTitleJp = newer.tj || older.tj || null;
    const active = Number(newer.bm) === 1;

    return {
      k: newer.k,
      s: newer.s || older.s,
      id: newer.id || older.id,
      url: newer.url || older.url,
      t: bestTitle,
      tj: bestTitleJp,
      nt: newer.nt || older.nt || normalizeTitleForMatch(bestTitle),
      ntj:
        newer.ntj ||
        older.ntj ||
        (bestTitleJp ? normalizeTitleForMatch(bestTitleJp) : null),
      a: newer.a || older.a || null,
      bm: active ? 1 : 0,
      bAt: active ? newer.bAt || older.bAt || newer.u || 0 : null,
      u: Math.max(localEntry.u || 0, remoteEntry.u || 0),
    };
  }

  // =========================================================================
  // GitHub Repository NDJSON Sync Engine (History + Bookmarks)
  // =========================================================================
  (function scrubLegacyStoredToken() {
    const raw = GM_getValue(SYNC_CFG_STORAGE_KEY, null);
    if (raw && typeof raw === 'object' && 'token' in raw) {
      const { token: _removed, ...cleanCfg } = raw;
      GM_setValue(SYNC_CFG_STORAGE_KEY, cleanCfg);
    }
  })();

  function getGitHubSyncConfig() {
    const token = String(GITHUB_TOKEN || '').trim();
    const fallbackRepo = String(DEFAULT_GITHUB_REPO || '').trim();
    const raw = GM_getValue(SYNC_CFG_STORAGE_KEY, null);
    if (!raw || typeof raw !== 'object') {
      return {
        enabled: Boolean(fallbackRepo && token),
        repo: fallbackRepo,
        branch: 'main',
        path: 'history.ndjson',
        bookmarkPath: 'bookmarks.ndjson',
        token,
      };
    }
    const repo = (raw.repo || fallbackRepo || '').trim();
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(repo && token),
      repo,
      branch: (raw.branch || 'main').trim() || 'main',
      path: (raw.path || 'history.ndjson').replace(/^\/+/, '').trim() || 'history.ndjson',
      bookmarkPath:
        (raw.bookmarkPath || 'bookmarks.ndjson').replace(/^\/+/, '').trim() ||
        'bookmarks.ndjson',
      token,
    };
  }

  function saveGitHubSyncConfig(cfg) {
    GM_setValue(SYNC_CFG_STORAGE_KEY, {
      enabled: Boolean(cfg.enabled),
      repo: (cfg.repo || '').trim(),
      branch: (cfg.branch || 'main').trim() || 'main',
      path: (cfg.path || 'history.ndjson').replace(/^\/+/, '').trim() || 'history.ndjson',
      bookmarkPath:
        (cfg.bookmarkPath || 'bookmarks.ndjson').replace(/^\/+/, '').trim() ||
        'bookmarks.ndjson',
    });
  }

  function getGitHubSyncMeta() {
    return GM_getValue(SYNC_META_STORAGE_KEY, { lastSyncAt: 0, lastStatus: 'Never synced' });
  }

  function setGitHubSyncMeta(meta) {
    GM_setValue(SYNC_META_STORAGE_KEY, meta);
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function base64ToUtf8(b64) {
    const clean = b64.replace(/\s+/g, '');
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  function ghApiRequest({ method = 'GET', url, token, body = null }) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        data: body ? JSON.stringify(body) : null,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        timeout: 25000,
        onload: (res) => {
          let parsed = null;
          try {
            parsed = res.responseText ? JSON.parse(res.responseText) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.status, data: parsed, text: res.responseText || '' });
        },
        onerror: (err) => reject(new Error(err?.error || 'GitHub network error')),
        ontimeout: () => reject(new Error('GitHub request timed out')),
      });
    });
  }

  async function syncSingleNdjsonFileOnGitHub({
    cfg,
    filePath,
    localMap,
    parseFn,
    mergeFn,
    commitLabel,
    forcePush,
  }) {
    const encodedPath = filePath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const apiUrl = `https://api.github.com/repos/${cfg.repo}/contents/${encodedPath}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const getRes = await ghApiRequest({
        method: 'GET',
        url: `${apiUrl}?ref=${encodeURIComponent(cfg.branch)}`,
        token: cfg.token,
      });

      let remoteSha = null;
      let remoteMap = new Map();

      if (getRes.status === 200 && getRes.data) {
        remoteSha = getRes.data.sha || null;
        if (getRes.data.content) {
          remoteMap = parseFn(base64ToUtf8(getRes.data.content));
        } else if (getRes.data.download_url) {
          const rawRes = await ghApiRequest({
            method: 'GET',
            url: getRes.data.download_url,
            token: cfg.token,
          });
          if (rawRes.status === 200) {
            remoteMap = parseFn(rawRes.text);
          }
        }
      } else if (getRes.status !== 404) {
        const errMsg = getRes.data?.message || `GitHub HTTP ${getRes.status}`;
        throw new Error(errMsg);
      }

      const mergedMap = new Map();
      const allKeys = new Set([...localMap.keys(), ...remoteMap.keys()]);
      for (const k of allKeys) {
        mergedMap.set(k, mergeFn(localMap.get(k), remoteMap.get(k)));
      }

      const mergedNdjson = serializeMapToNdjson(mergedMap);
      const remoteNdjson = serializeMapToNdjson(remoteMap);

      if (forcePush || !remoteSha || mergedNdjson !== remoteNdjson) {
        const putBody = {
          message: `Sync ${commitLabel} (${mergedMap.size} records)`,
          content: utf8ToBase64(mergedNdjson ? `${mergedNdjson}\n` : ''),
          branch: cfg.branch,
          ...(remoteSha ? { sha: remoteSha } : {}),
        };

        const putRes = await ghApiRequest({
          method: 'PUT',
          url: apiUrl,
          token: cfg.token,
          body: putBody,
        });

        if (putRes.status === 409 && attempt === 0) {
          continue;
        }

        if (putRes.status !== 200 && putRes.status !== 201) {
          const errMsg = putRes.data?.message || `GitHub PUT HTTP ${putRes.status}`;
          throw new Error(errMsg);
        }
      }

      return mergedMap;
    }

    throw new Error(`GitHub sync conflict persisted for ${filePath}`);
  }

  async function syncWithGitHubRepo(forcePush = false) {
    const cfg = getGitHubSyncConfig();
    if (!cfg.enabled || !cfg.repo || !cfg.path) {
      return { ok: false, message: 'GitHub sync is not configured.' };
    }
    if (!cfg.token) {
      return { ok: false, message: 'Set GITHUB_TOKEN inside the userscript first.' };
    }

    if (syncInFlight) {
      return syncInFlight;
    }

    syncInFlight = (async () => {
      try {
        const bookmarkFilePath = cfg.bookmarkPath || 'bookmarks.ndjson';
        const [mergedHistory, mergedBookmarks] = await Promise.all([
          syncSingleNdjsonFileOnGitHub({
            cfg,
            filePath: cfg.path,
            localMap: ledgerMap,
            parseFn: parseHistoryNdjsonText,
            mergeFn: mergeLedgerEntries,
            commitLabel: 'download history',
            forcePush,
          }),
          syncSingleNdjsonFileOnGitHub({
            cfg,
            filePath: bookmarkFilePath,
            localMap: bookmarkMap,
            parseFn: parseBookmarksNdjsonText,
            mergeFn: mergeBookmarkEntries,
            commitLabel: 'bookmarks',
            forcePush,
          }),
        ]);

        ledgerMap = mergedHistory;
        saveLedgerToStorage(false);

        bookmarkMap = mergedBookmarks;
        saveBookmarksToStorage(false);

        const dlActive = Array.from(ledgerMap.values()).filter(hasDownloadedFormats).length;
        const bmActive = Array.from(bookmarkMap.values()).filter(isBookmarkActive).length;
        const statusText = `Synced ${dlActive} DL · ${bmActive} ★ (${new Date().toLocaleTimeString()})`;
        setGitHubSyncMeta({ lastSyncAt: Date.now(), lastStatus: statusText });
        return { ok: true, message: statusText };
      } catch (err) {
        const msg = err.message || 'Sync failed';
        setGitHubSyncMeta({ lastSyncAt: Date.now(), lastStatus: `Error: ${msg}` });
        return { ok: false, message: msg };
      } finally {
        syncInFlight = null;
      }
    })();

    return syncInFlight;
  }

  function scheduleGitHubPush() {
    const cfg = getGitHubSyncConfig();
    if (!cfg.enabled || !cfg.repo || !cfg.token) return;
    clearTimeout(debouncedPushTimer);
    debouncedPushTimer = setTimeout(() => {
      syncWithGitHubRepo(true);
    }, 2200);
  }

  function pullBothLedgersToStorage(forceImmediate = false) {
    const cfg = getGitHubSyncConfig();
    if (!cfg.enabled || !cfg.repo || !cfg.token) return;
    const meta = getGitHubSyncMeta();
    const elapsed = Date.now() - (meta.lastSyncAt || 0);
    if (forceImmediate || elapsed > FOCUS_PULL_COOLDOWN_MS) {
      syncWithGitHubRepo(false);
    }
  }

  function setupAutoPullOnBrowserOpen() {
    let isNewBrowserSession = true;
    try {
      if (sessionStorage.getItem(SESSION_PULL_FLAG_KEY) === '1') {
        isNewBrowserSession = false;
      } else {
        sessionStorage.setItem(SESSION_PULL_FLAG_KEY, '1');
      }
    } catch {
      // Fallback if sessionStorage is restricted
    }

    if (isNewBrowserSession) {
      pullBothLedgersToStorage(true);
    } else {
      pullBothLedgersToStorage(false);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        pullBothLedgersToStorage(false);
      }
    });

    window.addEventListener('focus', () => {
      pullBothLedgersToStorage(false);
    });

    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const meta = getGitHubSyncMeta();
      if (Date.now() - (meta.lastSyncAt || 0) > AUTO_SYNC_INTERVAL_MS) {
        pullBothLedgersToStorage(true);
      }
    }, 2 * 60 * 1000);
  }

  // =========================================================================
  // Ledger Settings, Bookmarks Viewer, Export/Import & Local Folder Backfill
  // =========================================================================
  GM_addStyle(`
    #eh-kk-ledger-modal-backdrop,
    #eh-kk-bookmarks-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483646;
      background: rgba(8, 10, 15, 0.78);
      backdrop-filter: blur(6px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
    }

    #eh-kk-ledger-modal-backdrop.eh-open,
    #eh-kk-bookmarks-modal-backdrop.eh-open {
      display: flex;
    }

    .eh-kk-modal {
      width: 490px;
      max-width: 100%;
      background: #13161f;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 14px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.85);
      color: #f1f5f9;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 13px;
      font-size: 13px;
    }

    .eh-kk-modal.eh-kk-bm-modal {
      width: 580px;
      max-height: 84vh;
    }

    .eh-kk-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .eh-kk-modal-title {
      font-size: 15px;
      font-weight: 700;
      color: #f8fafc;
    }

    .eh-kk-modal-close {
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #cbd5e1;
      border-radius: 7px;
      width: 26px;
      height: 26px;
      cursor: pointer;
      font-size: 15px;
      line-height: 1;
    }

    .eh-kk-modal-stats {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 11px;
      border-radius: 8px;
      background: rgba(30, 41, 59, 0.65);
      border: 1px solid rgba(148, 163, 184, 0.2);
      font-size: 12px;
      color: #cbd5e1;
    }

    .eh-kk-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .eh-kk-field label {
      font-size: 11.5px;
      font-weight: 600;
      color: #94a3b8;
    }

    .eh-kk-field input[type="text"],
    .eh-kk-field input[type="password"],
    .eh-kk-bm-search-input {
      width: 100%;
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: #0b0d13;
      color: #f8fafc;
      font-size: 12.5px;
      outline: none;
    }

    .eh-kk-field input:focus,
    .eh-kk-bm-search-input:focus {
      border-color: #38bdf8;
    }

    .eh-kk-row-2col {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .eh-kk-checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 600;
      color: #e2e8f0;
      cursor: pointer;
    }

    .eh-kk-modal-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
    }

    .eh-kk-mbtn {
      padding: 7px 11px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(39, 44, 58, 0.9);
      color: #f1f5f9;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    .eh-kk-mbtn:hover {
      background: rgba(56, 63, 82, 0.98);
      border-color: rgba(255, 255, 255, 0.32);
    }

    .eh-kk-mbtn.eh-primary {
      background: #2563eb;
      border-color: #60a5fa;
      color: #ffffff;
    }

    .eh-kk-mbtn.eh-primary:hover {
      background: #3b82f6;
    }

    .eh-kk-token-note {
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: #0b0d13;
      font-size: 12px;
      color: #94a3b8;
    }

    .eh-kk-token-note.eh-token-ok {
      border-color: rgba(74, 222, 128, 0.35);
      color: #86efac;
    }

    .eh-kk-token-note.eh-token-missing {
      border-color: rgba(251, 191, 36, 0.38);
      color: #fde68a;
    }

    .eh-kk-modal-status {
      font-size: 11.5px;
      color: #93c5fd;
      min-height: 16px;
    }

    .eh-kk-bm-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
      overflow-y: auto;
      max-height: 48vh;
      padding-right: 4px;
    }

    .eh-kk-bm-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 11px;
      border-radius: 9px;
      background: rgba(23, 27, 38, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.1);
    }

    .eh-kk-bm-item:hover {
      border-color: rgba(250, 204, 21, 0.35);
      background: rgba(30, 35, 49, 0.96);
    }

    .eh-kk-bm-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
      flex: 1;
    }

    .eh-kk-bm-title {
      font-size: 13px;
      font-weight: 600;
      color: #f8fafc !important;
      text-decoration: none !important;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-kk-bm-title:hover {
      color: #fde047 !important;
      text-decoration: underline !important;
    }

    .eh-kk-bm-sub {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: #94a3b8;
    }

    .eh-kk-bm-site-tag {
      padding: 1px 5px;
      border-radius: 4px;
      font-weight: 700;
      font-size: 10px;
      text-transform: uppercase;
      background: rgba(250, 204, 21, 0.14);
      border: 1px solid rgba(250, 204, 21, 0.35);
      color: #fde047;
    }

    .eh-kk-bm-remove-btn {
      padding: 5px 9px;
      border-radius: 6px;
      border: 1px solid rgba(248, 113, 113, 0.35);
      background: rgba(127, 29, 29, 0.38);
      color: #fecaca;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
    }

    .eh-kk-bm-remove-btn:hover {
      background: rgba(153, 27, 27, 0.72);
      border-color: #f87171;
      color: #ffffff;
    }

    .eh-kk-bm-empty {
      text-align: center;
      padding: 28px 12px;
      color: #64748b;
      font-size: 13px;
    }
  `);

  let modalBackdrop = null;
  let bookmarksBackdrop = null;

  function openBookmarksModal() {
    if (!bookmarksBackdrop) {
      bookmarksBackdrop = document.createElement('div');
      bookmarksBackdrop.id = 'eh-kk-bookmarks-modal-backdrop';
      bookmarksBackdrop.innerHTML = `
        <div class="eh-kk-modal eh-kk-bm-modal">
          <div class="eh-kk-modal-header">
            <span class="eh-kk-modal-title"><span style="color:#facc15;">★</span> Saved Bookmarks</span>
            <button type="button" class="eh-kk-modal-close" title="Close">×</button>
          </div>

          <input type="text" class="eh-kk-bm-search-input" placeholder="Filter bookmarks by title, Japanese title, or author..." />

          <div class="eh-kk-bm-list" data-bm-list></div>

          <div class="eh-kk-modal-actions" style="justify-content: space-between; align-items: center;">
            <div style="display:flex; gap:7px; flex-wrap:wrap;">
              <button type="button" class="eh-kk-mbtn" data-bm-export>Export bookmarks.ndjson</button>
              <button type="button" class="eh-kk-mbtn" data-bm-import>Import .ndjson / .json</button>
            </div>
            <span style="font-size:11.5px; color:#94a3b8;" data-bm-count>0 bookmarks</span>
          </div>

          <div class="eh-kk-modal-status" data-bm-status></div>
          <input type="file" accept=".ndjson,.jsonl,.json" style="display:none;" data-bm-file-input />
        </div>
      `;
      document.body.appendChild(bookmarksBackdrop);

      const closeBm = () => bookmarksBackdrop.classList.remove('eh-open');
      bookmarksBackdrop.querySelector('.eh-kk-modal-close').addEventListener('click', closeBm);
      bookmarksBackdrop.addEventListener('click', (e) => {
        if (e.target === bookmarksBackdrop) closeBm();
      });

      const searchInput = bookmarksBackdrop.querySelector('.eh-kk-bm-search-input');
      const statusEl = bookmarksBackdrop.querySelector('[data-bm-status]');
      const fileInput = bookmarksBackdrop.querySelector('[data-bm-file-input]');

      searchInput.addEventListener('input', () => {
        renderBookmarksList(searchInput.value);
      });

      bookmarksBackdrop.querySelector('[data-bm-export]').addEventListener('click', () => {
        const content = serializeMapToNdjson(bookmarkMap);
        const blob = new Blob([content ? `${content}\n` : ''], { type: 'application/x-ndjson' });
        const url = URL.createObjectURL(blob);
        triggerBrowserDownloadForIDM(
          url,
          `doujin-bookmarks-${new Date().toISOString().slice(0, 10)}.ndjson`
        );
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        const activeTotal = Array.from(bookmarkMap.values()).filter(isBookmarkActive).length;
        statusEl.textContent = `Exported ${activeTotal} active bookmarks.`;
      });

      bookmarksBackdrop.querySelector('[data-bm-import]').addEventListener('click', () => {
        fileInput.value = '';
        fileInput.click();
      });

      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const text = await file.text();
        let importedMap = new Map();
        const trimmed = text.trim();
        if (trimmed.startsWith('[')) {
          try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) {
              importedMap = parseBookmarksNdjsonText(arr.map((o) => JSON.stringify(o)).join('\n'));
            }
          } catch {
            statusEl.textContent = 'Invalid JSON array file.';
            return;
          }
        } else {
          importedMap = parseBookmarksNdjsonText(trimmed);
        }

        for (const [k, rec] of importedMap.entries()) {
          bookmarkMap.set(k, mergeBookmarkEntries(bookmarkMap.get(k), rec));
        }
        saveBookmarksToStorage(true);
        renderBookmarksList(searchInput.value);
        statusEl.textContent = `Merged ${importedMap.size} bookmark records from ${file.name}.`;
      });
    }

    function renderBookmarksList(filterQuery = '') {
      const listEl = bookmarksBackdrop.querySelector('[data-bm-list]');
      const countEl = bookmarksBackdrop.querySelector('[data-bm-count]');
      const q = (filterQuery || '').trim().toLowerCase();

      const activeItems = Array.from(bookmarkMap.values())
        .filter(isBookmarkActive)
        .sort((a, b) => (b.bAt || b.u || 0) - (a.bAt || a.u || 0));

      countEl.textContent = `${activeItems.length} bookmarked`;

      const filtered = q
        ? activeItems.filter((item) => {
            const hay = `${item.t || ''} ${item.tj || ''} ${item.a || ''} ${item.k}`.toLowerCase();
            return hay.includes(q);
          })
        : activeItems;

      if (filtered.length === 0) {
        listEl.innerHTML = `<div class="eh-kk-bm-empty">${
          activeItems.length === 0
            ? 'No bookmarks yet. Click the ☆ star button on any gallery to save it here.'
            : 'No bookmarks match your filter.'
        }</div>`;
        return;
      }

      listEl.innerHTML = '';
      for (const item of filtered) {
        const row = document.createElement('div');
        row.className = 'eh-kk-bm-item';

        const siteLabel = item.s === 'kk' ? 'Koakuma' : 'E-H / ExH';
        const dateLabel = item.bAt ? new Date(item.bAt * 1000).toLocaleDateString() : '';
        const authorHtml = item.a ? `<span>by <strong>${escapeHtml(item.a)}</strong></span>` : '';
        const dateHtml = dateLabel ? `<span>· ${escapeHtml(dateLabel)}</span>` : '';

        row.innerHTML = `
          <div class="eh-kk-bm-info">
            <a class="eh-kk-bm-title" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.t || item.k)}">${escapeHtml(item.t || item.k)}</a>
            <div class="eh-kk-bm-sub">
              <span class="eh-kk-bm-site-tag">${siteLabel}</span>
              ${authorHtml}
              ${dateHtml}
            </div>
          </div>
          <button type="button" class="eh-kk-bm-remove-btn" title="Remove bookmark">Unstar</button>
        `;

        row.querySelector('.eh-kk-bm-remove-btn').addEventListener('click', () => {
          removeBookmarkFromLedger({
            site: item.s,
            id: item.id,
            title: item.t,
            titleJp: item.tj,
          });
          renderBookmarksList(bookmarksBackdrop.querySelector('.eh-kk-bm-search-input').value);
        });

        listEl.appendChild(row);
      }
    }

    bookmarksBackdrop.querySelector('.eh-kk-bm-search-input').value = '';
    bookmarksBackdrop.querySelector('[data-bm-status]').textContent = '';
    renderBookmarksList('');
    bookmarksBackdrop.classList.add('eh-open');
  }

  function openLedgerSettingsModal() {
    if (!modalBackdrop) {
      modalBackdrop = document.createElement('div');
      modalBackdrop.id = 'eh-kk-ledger-modal-backdrop';
      modalBackdrop.innerHTML = `
        <div class="eh-kk-modal">
          <div class="eh-kk-modal-header">
            <span class="eh-kk-modal-title">NDJSON Ledgers & GitHub Sync</span>
            <button type="button" class="eh-kk-modal-close" title="Close">×</button>
          </div>

          <div class="eh-kk-modal-stats">
            <span data-ledger-count>0 downloads · 0 bookmarks</span>
            <span data-sync-meta>Never synced</span>
          </div>

          <label class="eh-kk-checkbox-row">
            <input type="checkbox" data-cfg-enabled />
            <span>Enable automatic GitHub repository NDJSON sync</span>
          </label>

          <div class="eh-kk-row-2col">
            <div class="eh-kk-field">
              <label>Repository (owner/repo)</label>
              <input type="text" data-cfg-repo placeholder="e.g. nagefurin/doujin-ledger" />
            </div>
            <div class="eh-kk-field">
              <label>Branch</label>
              <input type="text" data-cfg-branch placeholder="main" />
            </div>
          </div>

          <div class="eh-kk-row-2col">
            <div class="eh-kk-field">
              <label>Downloads NDJSON Path</label>
              <input type="text" data-cfg-path placeholder="history.ndjson" />
            </div>
            <div class="eh-kk-field">
              <label>Bookmarks NDJSON Path</label>
              <input type="text" data-cfg-bm-path placeholder="bookmarks.ndjson" />
            </div>
          </div>

          <div class="eh-kk-field">
            <label>GitHub Token (Hardcoded in Userscript)</label>
            <div class="eh-kk-token-note" data-cfg-token-status></div>
          </div>

          <div class="eh-kk-modal-actions">
            <button type="button" class="eh-kk-mbtn eh-primary" data-act-save-sync>Save & Sync Now</button>
            <button type="button" class="eh-kk-mbtn" data-act-open-bm>★ View Bookmarks</button>
            <button type="button" class="eh-kk-mbtn" data-act-export-ndjson>Export History</button>
            <button type="button" class="eh-kk-mbtn" data-act-import-file>Import History</button>
            <button type="button" class="eh-kk-mbtn" data-act-scan-folder>Scan Local Folder</button>
          </div>

          <div class="eh-kk-modal-status" data-modal-status></div>
          <input type="file" accept=".ndjson,.jsonl,.json" style="display:none;" data-hidden-file-input />
          <input type="file" webkitdirectory directory multiple style="display:none;" data-hidden-folder-input />
        </div>
      `;
      document.body.appendChild(modalBackdrop);

      const closeModal = () => modalBackdrop.classList.remove('eh-open');
      modalBackdrop.querySelector('.eh-kk-modal-close').addEventListener('click', closeModal);
      modalBackdrop.addEventListener('click', (e) => {
        if (e.target === modalBackdrop) closeModal();
      });

      const statusEl = modalBackdrop.querySelector('[data-modal-status]');
      const fileInput = modalBackdrop.querySelector('[data-hidden-file-input]');
      const folderInput = modalBackdrop.querySelector('[data-hidden-folder-input]');

      modalBackdrop.querySelector('[data-act-open-bm]').addEventListener('click', () => {
        closeModal();
        openBookmarksModal();
      });

      modalBackdrop.querySelector('[data-act-save-sync]').addEventListener('click', async () => {
        const newCfg = {
          enabled: modalBackdrop.querySelector('[data-cfg-enabled]').checked,
          repo: modalBackdrop.querySelector('[data-cfg-repo]').value.trim(),
          branch: modalBackdrop.querySelector('[data-cfg-branch]').value.trim() || 'main',
          path: modalBackdrop.querySelector('[data-cfg-path]').value.trim() || 'history.ndjson',
          bookmarkPath:
            modalBackdrop.querySelector('[data-cfg-bm-path]').value.trim() || 'bookmarks.ndjson',
        };
        saveGitHubSyncConfig(newCfg);
        statusEl.textContent = 'Syncing history & bookmarks with GitHub...';
        const res = await syncWithGitHubRepo(true);
        statusEl.textContent = res.message;
        refreshModalStats();
      });

      modalBackdrop.querySelector('[data-act-export-ndjson]').addEventListener('click', () => {
        const content = serializeMapToNdjson(ledgerMap);
        const blob = new Blob([content ? `${content}\n` : ''], { type: 'application/x-ndjson' });
        const url = URL.createObjectURL(blob);
        triggerBrowserDownloadForIDM(
          url,
          `doujin-history-${new Date().toISOString().slice(0, 10)}.ndjson`
        );
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        statusEl.textContent = `Exported ${ledgerMap.size} history records to NDJSON.`;
      });

      modalBackdrop.querySelector('[data-act-import-file]').addEventListener('click', () => {
        fileInput.value = '';
        fileInput.click();
      });

      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const text = await file.text();
        let importedMap = new Map();
        const trimmed = text.trim();
        if (trimmed.startsWith('[')) {
          try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) {
              importedMap = parseHistoryNdjsonText(arr.map((o) => JSON.stringify(o)).join('\n'));
            }
          } catch {
            statusEl.textContent = 'Invalid JSON array file.';
            return;
          }
        } else {
          importedMap = parseHistoryNdjsonText(trimmed);
        }

        for (const [k, rec] of importedMap.entries()) {
          ledgerMap.set(k, mergeLedgerEntries(ledgerMap.get(k), rec));
        }
        saveLedgerToStorage(true);
        refreshModalStats();
        statusEl.textContent = `Merged ${importedMap.size} records from ${file.name}.`;
      });

      modalBackdrop.querySelector('[data-act-scan-folder]').addEventListener('click', () => {
        folderInput.value = '';
        folderInput.click();
      });

      folderInput.addEventListener('change', () => {
        const files = Array.from(folderInput.files || []);
        let added = 0;
        const ts = nowSec();

        for (const f of files) {
          if (!/\.(zip|cbz|cbr|7z|rar)$/i.test(f.name)) continue;
          const baseName = f.name.replace(/\.(zip|cbz|cbr|7z|rar)$/i, '').trim();
          const gidMatch = baseName.match(/\[(\d{5,8})\]$/);
          const cleanTitle = baseName.replace(/\s*\[\d{5,8}\]$/, '').trim();
          const nt = normalizeTitleForMatch(cleanTitle);
          if (!nt && !gidMatch) continue;

          const key = gidMatch ? `eh:${gidMatch[1]}` : `local:${nt}`;
          if (!ledgerMap.has(key) || !hasDownloadedFormats(ledgerMap.get(key))) {
            ledgerMap.set(key, {
              k: key,
              s: gidMatch ? 'eh' : 'local',
              id: gidMatch ? gidMatch[1] : nt,
              t: cleanTitle,
              tj: null,
              nt,
              ntj: null,
              a: parseAuthorFromTitle(cleanTitle) || null,
              dl: { manual: ts },
              u: ts,
            });
            added++;
          }
        }

        if (added > 0) {
          saveLedgerToStorage(true);
        }
        refreshModalStats();
        statusEl.textContent = `Scanned ${files.length} files, added ${added} new archives.`;
      });
    }

    function refreshModalStats() {
      const dlCount = Array.from(ledgerMap.values()).filter(hasDownloadedFormats).length;
      const bmCount = Array.from(bookmarkMap.values()).filter(isBookmarkActive).length;
      modalBackdrop.querySelector('[data-ledger-count]').textContent =
        `${dlCount} downloads · ${bmCount} bookmarks`;
      const meta = getGitHubSyncMeta();
      modalBackdrop.querySelector('[data-sync-meta]').textContent = meta.lastStatus || 'Never synced';
    }

    const cfg = getGitHubSyncConfig();
    modalBackdrop.querySelector('[data-cfg-enabled]').checked = cfg.enabled;
    modalBackdrop.querySelector('[data-cfg-repo]').value = cfg.repo;
    modalBackdrop.querySelector('[data-cfg-branch]').value = cfg.branch || 'main';
    modalBackdrop.querySelector('[data-cfg-path]').value = cfg.path || 'history.ndjson';
    modalBackdrop.querySelector('[data-cfg-bm-path]').value =
      cfg.bookmarkPath || 'bookmarks.ndjson';
    const tokenStatusEl = modalBackdrop.querySelector('[data-cfg-token-status]');
    if (cfg.token) {
      tokenStatusEl.className = 'eh-kk-token-note eh-token-ok';
      tokenStatusEl.textContent = `✓ Loaded from GITHUB_TOKEN inside script (${cfg.token.slice(0, 10)}...)`;
    } else {
      tokenStatusEl.className = 'eh-kk-token-note eh-token-missing';
      tokenStatusEl.textContent = '⚠ Empty — set const GITHUB_TOKEN = "..." at the top of the userscript.';
    }
    modalBackdrop.querySelector('[data-modal-status]').textContent = '';
    refreshModalStats();
    modalBackdrop.classList.add('eh-open');
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('★ Open Saved Bookmarks', openBookmarksModal);
    GM_registerMenuCommand('⚙ NDJSON Ledgers & GitHub Sync', openLedgerSettingsModal);
    GM_registerMenuCommand('↓ Pull Both Ledgers to Storage', () => {
      syncWithGitHubRepo(false).then((res) => {
        alert(res.message);
      });
    });
    GM_registerMenuCommand('↻ Sync Ledgers Now (GitHub)', () => {
      syncWithGitHubRepo(true).then((res) => {
        alert(res.message);
      });
    });
  }

  function buildSearchUrls(title, author) {
    const cleanTitle = (title || '').trim();
    const cleanAuthor = (author || '').trim();
    const chaikaTitleQuery = cleanTitle || cleanAuthor;

    return {
      title: {
        koakuma: cleanTitle
          ? `https://koakuma.moe/?q=${encodeURIComponent(cleanTitle)}`
          : 'https://koakuma.moe/',
        ehentai: cleanTitle
          ? `https://e-hentai.org/?f_search=${encodeURIComponent(cleanTitle)}`
          : 'https://e-hentai.org/',
        exhentai: cleanTitle
          ? `https://exhentai.org/?f_search=${encodeURIComponent(cleanTitle)}`
          : 'https://exhentai.org/',
        chaika: chaikaTitleQuery
          ? `https://panda.chaika.moe/search/?qsearch=${encodeURIComponent(chaikaTitleQuery)}`
          : 'https://panda.chaika.moe/',
      },
      author: cleanAuthor
        ? {
            koakuma: `https://koakuma.moe/?q=${encodeURIComponent(cleanAuthor)}`,
            ehentai: `https://e-hentai.org/?f_search=${encodeURIComponent(cleanAuthor)}`,
            exhentai: `https://exhentai.org/?f_search=${encodeURIComponent(cleanAuthor)}`,
            chaika: `https://panda.chaika.moe/search/?qsearch=${encodeURIComponent(cleanAuthor)}`,
          }
        : null,
    };
  }

  // =========================================================================
  // Koakuma.moe Integration (Hidden Same-Origin Iframe Download + Bookmarks)
  // =========================================================================
  if (IS_KOAKUMA) {
    initKoakumaIntegration();
    setupAutoPullOnBrowserOpen();
    return;
  }

  function initKoakumaIntegration() {
    const kkSizeCache = new Map();
    const kkSizeInFlight = new Map();
    const boundCards = new Set();

    GM_addStyle(`
      @keyframes ehKkStripe {
        0% { background-position: 0 0; }
        100% { background-position: 24px 0; }
      }

      .eh-kk-card-host {
        position: relative !important;
      }

      .eh-kk-card-host.eh-kk-dl-marked img {
        filter: blur(5px) brightness(0.54) !important;
        transition: filter 0.2s ease !important;
      }

      .eh-kk-card-host.eh-kk-dl-marked:hover img {
        filter: none !important;
      }

      .eh-kk-badge-stack {
        position: absolute;
        top: 6px;
        left: 6px;
        z-index: 35;
        display: flex;
        align-items: center;
        gap: 4px;
        pointer-events: none;
      }

      .eh-kk-dl-badge {
        display: none;
        align-items: center;
        padding: 2px 7px;
        border-radius: 5px;
        font-size: 10.5px;
        font-weight: 700;
        color: #dcfce7;
        background: rgba(20, 83, 45, 0.92);
        border: 1px solid rgba(74, 222, 128, 0.55);
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.65);
      }

      .eh-kk-card-host.eh-kk-dl-marked .eh-kk-dl-badge {
        display: inline-flex;
      }

      .eh-kk-bm-badge {
        display: none;
        align-items: center;
        padding: 2px 6px;
        border-radius: 5px;
        font-size: 11px;
        font-weight: 700;
        line-height: 1.2;
        color: #fef08a;
        background: rgba(113, 63, 18, 0.92);
        border: 1px solid rgba(250, 204, 21, 0.65);
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.65);
      }

      .eh-kk-card-host.eh-kk-bm-marked .eh-kk-bm-badge {
        display: inline-flex;
      }

      .eh-kk-hover-bar {
        position: absolute;
        left: 6px;
        right: 6px;
        bottom: 6px;
        z-index: 40;
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 6px;
        border-radius: 8px;
        background: rgba(15, 17, 22, 0.95);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.78), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        opacity: 0;
        transform: translateY(3px);
        pointer-events: none;
        transition: opacity 0.15s ease, transform 0.15s ease;
        backdrop-filter: blur(8px);
      }

      .eh-kk-card-host:hover .eh-kk-hover-bar,
      .eh-kk-hover-bar:focus-within,
      .eh-kk-hover-bar.eh-kk-busy {
        opacity: 1;
        transform: translateY(0);
        pointer-events: auto;
      }

      .eh-kk-hover-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px;
      }

      .eh-kk-row-tag {
        font-size: 10px;
        font-weight: 700;
        color: #94a3b8;
        padding: 0 2px;
        white-space: nowrap;
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .eh-kk-error-note {
        font-size: 10.5px;
        color: #fca5a5;
        background: rgba(127, 29, 29, 0.48);
        border: 1px solid rgba(248, 113, 113, 0.4);
        border-radius: 5px;
        padding: 3px 6px;
        line-height: 1.3;
        word-break: break-word;
        display: none;
      }

      .eh-kk-error-note.eh-kk-visible {
        display: block;
      }

      .eh-kk-inline-actions {
        display: flex;
        flex-direction: column;
        gap: 7px;
        margin-top: 10px;
        padding: 9px 11px;
        border-radius: 9px;
        background: rgba(20, 23, 30, 0.85);
        border: 1px solid rgba(255, 255, 255, 0.12);
      }

      .eh-kk-inline-group {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }

      .eh-kk-inline-label {
        font-size: 12px;
        font-weight: 600;
        color: #94a3b8;
        min-width: 64px;
      }

      .eh-kk-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        padding: 3px 8px;
        border-radius: 6px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        line-height: 1.25;
        text-decoration: none !important;
        color: #e2e8f0 !important;
        background: rgba(39, 43, 54, 0.92);
        border: 1px solid rgba(255, 255, 255, 0.14);
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease;
      }

      .eh-kk-btn:hover:not(:disabled) {
        background: rgba(56, 62, 77, 0.96);
        border-color: rgba(255, 255, 255, 0.3);
        color: #ffffff !important;
        transform: translateY(-0.5px);
      }

      .eh-kk-btn:disabled {
        opacity: 0.65;
        cursor: not-allowed;
      }

      .eh-kk-btn.eh-kk-btn-primary {
        background: linear-gradient(135deg, #2563eb, #1d4ed8);
        border-color: rgba(96, 165, 250, 0.55);
        color: #ffffff !important;
      }

      .eh-kk-btn.eh-kk-btn-primary:hover:not(:disabled) {
        background: linear-gradient(135deg, #3b82f6, #2563eb);
        border-color: #93c5fd;
      }

      .eh-kk-btn.eh-kk-btn-opt {
        background: linear-gradient(135deg, #0f766e, #115e59);
        border-color: rgba(45, 212, 191, 0.48);
        color: #f0fdfa !important;
      }

      .eh-kk-btn.eh-kk-btn-opt:hover:not(:disabled) {
        background: linear-gradient(135deg, #14b8a6, #0d9488);
        border-color: #5eead4;
      }

      .eh-kk-btn.eh-kk-btn-author {
        background: rgba(30, 58, 95, 0.65);
        border-color: rgba(96, 165, 250, 0.32);
        color: #bae6fd !important;
      }

      .eh-kk-btn.eh-kk-btn-author:hover:not(:disabled) {
        background: rgba(37, 74, 122, 0.85);
        border-color: rgba(125, 211, 252, 0.6);
        color: #ffffff !important;
      }

      .eh-kk-btn.eh-kk-btn-starred {
        background: rgba(113, 63, 18, 0.86);
        border-color: rgba(250, 204, 21, 0.62);
        color: #fef08a !important;
      }

      .eh-kk-btn.eh-kk-btn-starred:hover:not(:disabled) {
        background: rgba(133, 77, 14, 0.95);
        border-color: #fde047;
        color: #ffffff !important;
      }

      .eh-kk-btn.eh-kk-working {
        opacity: 0.94 !important;
        border-color: #7dd3fc !important;
        background-image: linear-gradient(
          -45deg,
          rgba(255, 255, 255, 0.16) 25%,
          transparent 25%,
          transparent 50%,
          rgba(255, 255, 255, 0.16) 50%,
          rgba(255, 255, 255, 0.16) 75%,
          transparent 75%,
          transparent
        ) !important;
        background-size: 24px 24px !important;
        animation: ehKkStripe 0.85s linear infinite;
      }

      .eh-kk-btn.eh-kk-success {
        background: linear-gradient(135deg, #16a34a, #15803d) !important;
        border-color: #4ade80 !important;
        color: #ffffff !important;
      }

      .eh-kk-btn.eh-kk-error {
        background: rgba(153, 27, 27, 0.88) !important;
        border-color: #f87171 !important;
        color: #fecaca !important;
      }

      .eh-kk-btn-size {
        font-size: 10px;
        font-weight: 500;
        opacity: 0.9;
        padding-left: 4px;
        border-left: 1px solid rgba(255, 255, 255, 0.25);
      }

      .eh-kk-inline-actions .eh-kk-btn {
        padding: 5px 10px;
        font-size: 12px;
      }
    `);

    function stopEvent(el) {
      ['click', 'mousedown', 'mouseup'].forEach((evt) => {
        el.addEventListener(evt, (e) => {
          e.stopPropagation();
        });
      });
    }

    function createExternalLinkBtn(label, href, title, variant = 'default') {
      const a = document.createElement('a');
      a.className = 'eh-kk-btn';
      if (variant === 'author') a.classList.add('eh-kk-btn-author');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = label;
      if (title) a.title = title;
      stopEvent(a);
      return a;
    }

    function normalizeKoakumaGalleryUrl(rawHref) {
      try {
        const u = new URL(rawHref, window.location.origin);
        const m = u.pathname.match(/^(\/g\/(\d+)(?:\/[0-9a-f]+)?)/i);
        if (!m) return null;
        return {
          url: `${u.origin}${m[1]}`,
          id: m[2],
        };
      } catch {
        return null;
      }
    }

    function extractSizesFromDownloadDoc(doc) {
      let originalSize = '';
      let optimizedSize = '';

      const labels = Array.from(doc.querySelectorAll('label, div, span, p'));
      for (const el of labels) {
        if (el.children.length > 2) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!originalSize) {
          const origMatch = txt.match(/\bOriginal\s*\[([^\]]+)\]/i);
          if (origMatch) originalSize = origMatch[1].trim();
        }
        if (!optimizedSize) {
          const optMatch = txt.match(/\bOptimized\s*\[([^\]]+)\]/i);
          if (optMatch) optimizedSize = optMatch[1].trim();
        }
      }

      return { originalSize, optimizedSize };
    }

    function selectRadioByLabelText(doc, pattern) {
      const radios = Array.from(doc.querySelectorAll('input[type="radio"]'));
      for (const radio of radios) {
        const label =
          (radio.id && doc.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) ||
          radio.closest('label') ||
          radio.parentElement;
        const txt = (label?.textContent || '').replace(/\s+/g, ' ').trim();
        if (pattern.test(txt)) {
          if (!radio.checked) {
            radio.click();
            radio.checked = true;
            radio.dispatchEvent(new Event('change', { bubbles: true }));
            radio.dispatchEvent(new Event('input', { bubbles: true }));
          }
          return true;
        }
      }
      return false;
    }

    function createHiddenDownloadIframe(downloadUrl) {
      const iframe = document.createElement('iframe');
      iframe.src = downloadUrl;
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      iframe.style.cssText =
        'position:fixed;left:-9999px;top:0;width:960px;height:800px;opacity:0;pointer-events:none;border:0;z-index:-1;';
      document.body.appendChild(iframe);
      return iframe;
    }

    function prefetchKoakumaSizes(meta) {
      if (kkSizeCache.has(meta.galleryUrl)) {
        return Promise.resolve(kkSizeCache.get(meta.galleryUrl));
      }
      if (kkSizeInFlight.has(meta.galleryUrl)) {
        return kkSizeInFlight.get(meta.galleryUrl);
      }

      const promise = new Promise((resolve) => {
        const iframe = createHiddenDownloadIframe(meta.downloadUrl);
        let done = false;

        const finish = (sizes) => {
          if (done) return;
          done = true;
          clearInterval(pollTimer);
          clearTimeout(timeoutTimer);
          try {
            iframe.remove();
          } catch {
            // Ignore
          }
          kkSizeInFlight.delete(meta.galleryUrl);
          if (sizes.originalSize || sizes.optimizedSize) {
            kkSizeCache.set(meta.galleryUrl, sizes);
          }
          resolve(sizes);
        };

        const pollTimer = setInterval(() => {
          try {
            const idoc = iframe.contentDocument;
            if (!idoc) return;
            const sizes = extractSizesFromDownloadDoc(idoc);
            if (sizes.originalSize || sizes.optimizedSize) {
              finish(sizes);
            }
          } catch {
            // Wait until accessible
          }
        }, 250);

        const timeoutTimer = setTimeout(() => {
          finish({ originalSize: '', optimizedSize: '' });
        }, 9000);
      });

      kkSizeInFlight.set(meta.galleryUrl, promise);
      return promise;
    }

    function triggerKoakumaIframeDownload(meta, qualityKey, onProgress) {
      return new Promise((resolve, reject) => {
        const iframe = createHiddenDownloadIframe(meta.downloadUrl);
        let settled = false;
        let downloadTriggered = false;
        let startedClick = false;
        let clickedSaveAgain = false;
        let hookInstalled = false;

        const cleanup = (delayMs = 0) => {
          clearInterval(mainTimer);
          clearTimeout(hardTimeout);
          setTimeout(() => {
            try {
              iframe.remove();
            } catch {
              // Ignore
            }
          }, delayMs);
        };

        const succeed = () => {
          if (settled) return;
          settled = true;
          const formatKey = qualityKey === 'original' ? 'koakuma_org' : 'koakuma_opt';
          recordDownloadInLedger({
            site: 'kk',
            id: meta.id,
            title: meta.title,
            titleJp: null,
            author: meta.author,
            formatKey,
          });
          cleanup(2800);
          resolve();
        };

        const fail = (errMsg) => {
          if (settled) return;
          settled = true;
          cleanup(0);
          reject(new Error(errMsg));
        };

        const installIframeHooks = (iwin) => {
          if (!iwin || hookInstalled) return;
          try {
            try {
              Object.defineProperty(iwin, 'showSaveFilePicker', {
                value: undefined,
                configurable: true,
              });
            } catch {
              iwin.showSaveFilePicker = undefined;
            }

            const origAnchorClick = iwin.HTMLAnchorElement.prototype.click;
            iwin.HTMLAnchorElement.prototype.click = function (...args) {
              const href = this.getAttribute('href') || this.href || '';
              const dlAttr = this.getAttribute('download') || '';
              if (href && (href.startsWith('blob:') || dlAttr || /\.(zip|cbz)$/i.test(href))) {
                downloadTriggered = true;
                if (href.startsWith('http://') || href.startsWith('https://')) {
                  triggerBrowserDownloadForIDM(href, dlAttr);
                  return;
                }
              }
              return origAnchorClick.apply(this, args);
            };
            hookInstalled = true;
          } catch {
            // Retry on next tick
          }
        };

        iframe.addEventListener('load', () => {
          installIframeHooks(iframe.contentWindow);
        });

        const hardTimeout = setTimeout(() => {
          fail('Timed out waiting for Koakuma archive to finish.');
        }, 180000);

        if (onProgress) onProgress('Loading...');

        const mainTimer = setInterval(async () => {
          if (settled) return;
          let iwin = null;
          let idoc = null;
          try {
            iwin = iframe.contentWindow;
            idoc = iframe.contentDocument;
          } catch {
            return;
          }
          if (!iwin || !idoc || !idoc.body) return;

          installIframeHooks(iwin);

          if (!startedClick) {
            const sizes = extractSizesFromDownloadDoc(idoc);
            if (sizes.originalSize || sizes.optimizedSize) {
              kkSizeCache.set(meta.galleryUrl, sizes);
            }

            const startBtn = Array.from(idoc.querySelectorAll('button')).find((b) =>
              /start\s*download/i.test((b.textContent || '').trim())
            );
            const hasRadios = idoc.querySelectorAll('input[type="radio"]').length > 0;

            if (startBtn && hasRadios) {
              startedClick = true;
              const targetPattern =
                qualityKey === 'original' ? /\bOriginal\b/i : /\bOptimized\b/i;
              selectRadioByLabelText(idoc, targetPattern);
              selectRadioByLabelText(idoc, /\bZIP\b/i);

              await sleep(150);
              if (onProgress) onProgress('Packing...');
              startBtn.click();
            }
            return;
          }

          if (downloadTriggered) {
            if (onProgress) onProgress('Saving...');
            succeed();
            return;
          }

          const bodyText = idoc.body.textContent || '';

          if (/sign\s*in|log\s*in/i.test(bodyText) && !/start\s*download/i.test(bodyText)) {
            fail('Login required on koakuma.moe.');
            return;
          }

          const pctMatch = bodyText.match(/(\d{1,3})\s*%/);
          const pageProgressMatch = bodyText.match(/(\d+)\s*\/\s*(\d+)\s*pages/i);
          if (onProgress) {
            if (pctMatch) {
              onProgress(`Packing ${pctMatch[1]}%...`);
            } else if (pageProgressMatch) {
              onProgress(`${pageProgressMatch[1]}/${pageProgressMatch[2]}p...`);
            }
          }

          const saveAgainBtn = Array.from(idoc.querySelectorAll('button')).find((b) =>
            /save\s*again/i.test((b.textContent || '').trim())
          );

          if (saveAgainBtn && !clickedSaveAgain) {
            clickedSaveAgain = true;
            if (onProgress) onProgress('Saving...');
            saveAgainBtn.click();
            await sleep(400);
            succeed();
          }
        }, 300);
      });
    }

    function createKoakumaQualityBtn(qualityKey, label, meta, containerEl, errorEl) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `eh-kk-btn ${
        qualityKey === 'original' ? 'eh-kk-btn-primary' : 'eh-kk-btn-opt'
      }`;

      let currentSize = '';

      const renderIdle = () => {
        btn.innerHTML = '';
        const formatKey = qualityKey === 'original' ? 'koakuma_org' : 'koakuma_opt';
        const existing = ledgerMap.get(`kk:${meta.id}`);
        const isDone = Boolean(existing && existing.dl && existing.dl[formatKey]);

        const lbl = document.createElement('span');
        lbl.textContent = isDone ? `${label} ✓` : label;
        btn.appendChild(lbl);

        if (currentSize) {
          const sz = document.createElement('span');
          sz.className = 'eh-kk-btn-size';
          sz.textContent = currentSize;
          btn.appendChild(sz);
        }
        btn.title = `Download ${label}${currentSize ? ` (${currentSize})` : ''} without leaving page`;
      };

      renderIdle();
      stopEvent(btn);

      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled) return;

        const allBtns = Array.from(containerEl.querySelectorAll('button.eh-kk-btn'));
        allBtns.forEach((b) => {
          b.disabled = true;
        });
        containerEl.classList.add('eh-kk-busy');
        btn.classList.remove('eh-kk-success', 'eh-kk-error');
        btn.classList.add('eh-kk-working');
        if (errorEl) {
          errorEl.textContent = '';
          errorEl.classList.remove('eh-kk-visible');
        }

        const setStatus = (txt) => {
          btn.textContent = txt;
        };

        try {
          await triggerKoakumaIframeDownload(meta, qualityKey, setStatus);
          const cached = kkSizeCache.get(meta.galleryUrl);
          if (cached) {
            currentSize =
              qualityKey === 'original' ? cached.originalSize : cached.optimizedSize;
          }

          btn.classList.remove('eh-kk-working');
          btn.classList.add('eh-kk-success');
          setStatus('Saved!');

          setTimeout(() => {
            btn.classList.remove('eh-kk-success');
            containerEl.classList.remove('eh-kk-busy');
            allBtns.forEach((b) => {
              b.disabled = false;
            });
            renderIdle();
          }, 1600);
        } catch (err) {
          btn.classList.remove('eh-kk-working');
          btn.classList.add('eh-kk-error');
          setStatus('Failed');
          if (errorEl) {
            errorEl.textContent = err.message || 'Download failed';
            errorEl.classList.add('eh-kk-visible');
          }

          setTimeout(() => {
            btn.classList.remove('eh-kk-error');
            containerEl.classList.remove('eh-kk-busy');
            allBtns.forEach((b) => {
              b.disabled = false;
            });
            renderIdle();
          }, 2400);
        }
      });

      return {
        btn,
        setSize(sz) {
          if (sz && sz !== currentSize) {
            currentSize = sz;
            if (!btn.disabled) renderIdle();
          }
        },
        refreshState() {
          if (!btn.disabled) renderIdle();
        },
      };
    }

    function createKoakumaStarToggleBtn(meta, compact = true) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'eh-kk-btn';
      if (compact) {
        btn.style.padding = '3px 9px';
      }
      stopEvent(btn);

      const syncLabel = () => {
        const bmMatch = findBookmarkMatch({ site: 'kk', id: meta.id, title: meta.title });
        if (bmMatch) {
          btn.classList.add('eh-kk-btn-starred');
          btn.textContent = '★ Bookmarked';
          btn.title = 'Bookmarked — Click to remove bookmark';
        } else {
          btn.classList.remove('eh-kk-btn-starred');
          btn.textContent = '☆ Bookmark';
          btn.title = 'Bookmark this gallery (auto-removes when downloaded)';
        }
      };

      syncLabel();

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleBookmarkInLedger({
          site: 'kk',
          id: meta.id,
          url: meta.galleryUrl,
          title: meta.title,
          titleJp: null,
          author: meta.author,
        });
        syncLabel();
      });

      return { btn, syncLabel };
    }

    function extractKoakumaCardMeta(cardEl, normInfo) {
      const links = Array.from(cardEl.querySelectorAll('a[href*="/g/"]'));
      let title = '';

      for (const a of links) {
        const txt = (a.textContent || '').trim();
        if (txt && txt.length > title.length && !/^(download|read|torrent)/i.test(txt)) {
          title = txt;
        }
      }

      if (!title) {
        const heading = cardEl.querySelector('h1, h2, h3, h4, [title]');
        title = (heading?.getAttribute('title') || heading?.textContent || '').trim();
      }

      if (!title) {
        const img = cardEl.querySelector('img[alt]');
        title = (img?.getAttribute('alt') || '').trim();
      }

      const artistLink = cardEl.querySelector('a[href*="artist:"], a[href*="/artist/"]');
      const groupLink = cardEl.querySelector('a[href*="group:"], a[href*="/group/"]');
      const tagAuthor = (artistLink?.textContent || groupLink?.textContent || '')
        .replace(/^artist:\s*/i, '')
        .replace(/^group:\s*/i, '')
        .trim();

      const author = tagAuthor || parseAuthorFromTitle(title);
      return {
        id: normInfo.id,
        galleryUrl: normInfo.url,
        downloadUrl: `${normInfo.url}/download`,
        title,
        author,
      };
    }

    function buildKoakumaHoverBar(meta) {
      const urls = buildSearchUrls(meta.title, meta.author);
      const bar = document.createElement('div');
      bar.className = 'eh-kk-hover-bar';

      const errorEl = document.createElement('div');
      errorEl.className = 'eh-kk-error-note';

      const dlRow = document.createElement('div');
      dlRow.className = 'eh-kk-hover-row';

      const origCtrl = createKoakumaQualityBtn('original', 'Original', meta, bar, errorEl);
      const optCtrl = createKoakumaQualityBtn('optimized', 'Optimized', meta, bar, errorEl);
      const starCtrl = createKoakumaStarToggleBtn(meta, true);

      dlRow.appendChild(origCtrl.btn);
      dlRow.appendChild(optCtrl.btn);
      dlRow.appendChild(starCtrl.btn);
      bar.appendChild(dlRow);

      const titleRow = document.createElement('div');
      titleRow.className = 'eh-kk-hover-row';

      const titleTag = document.createElement('span');
      titleTag.className = 'eh-kk-row-tag';
      titleTag.textContent = 'Title:';
      titleRow.appendChild(titleTag);

      titleRow.appendChild(
        createExternalLinkBtn('E-H', urls.title.ehentai, `Search title "${meta.title}" on E-Hentai`)
      );
      titleRow.appendChild(
        createExternalLinkBtn('ExH', urls.title.exhentai, `Search title "${meta.title}" on ExHentai`)
      );
      titleRow.appendChild(
        createExternalLinkBtn(
          'Chaika',
          urls.title.chaika,
          `Search title "${meta.title || meta.author}" on panda.chaika.moe`
        )
      );
      bar.appendChild(titleRow);

      if (meta.author && urls.author) {
        const authorRow = document.createElement('div');
        authorRow.className = 'eh-kk-hover-row';

        const tag = document.createElement('span');
        tag.className = 'eh-kk-row-tag';
        tag.textContent = `Author (${meta.author}):`;
        tag.title = meta.author;
        authorRow.appendChild(tag);

        authorRow.appendChild(
          createExternalLinkBtn(
            'E-H',
            urls.author.ehentai,
            `Search author "${meta.author}" on E-Hentai`,
            'author'
          )
        );
        authorRow.appendChild(
          createExternalLinkBtn(
            'ExH',
            urls.author.exhentai,
            `Search author "${meta.author}" on ExHentai`,
            'author'
          )
        );
        authorRow.appendChild(
          createExternalLinkBtn(
            'Koakuma',
            urls.author.koakuma,
            `Search author "${meta.author}" on Koakuma`,
            'author'
          )
        );
        authorRow.appendChild(
          createExternalLinkBtn(
            'Chaika',
            urls.author.chaika,
            `Search author "${meta.author}" on panda.chaika.moe`,
            'author'
          )
        );

        bar.appendChild(authorRow);
      }

      bar.appendChild(errorEl);

      return {
        bar,
        applySizes(sizes) {
          if (!sizes) return;
          origCtrl.setSize(sizes.originalSize);
          optCtrl.setSize(sizes.optimizedSize);
        },
        refreshButtons() {
          origCtrl.refreshState();
          optCtrl.refreshState();
          starCtrl.syncLabel();
        },
      };
    }

    function applyKoakumaCardBadgeState(coverWrapper, dlBadgeEl, bmBadgeEl, meta, barControls) {
      const match = findLedgerMatch({ site: 'kk', id: meta.id, title: meta.title });
      if (match) {
        coverWrapper.classList.add('eh-kk-dl-marked');
        dlBadgeEl.textContent = formatDownloadBadgeText(match.entry);
        dlBadgeEl.title = formatDownloadSummary(match.entry);
      } else {
        coverWrapper.classList.remove('eh-kk-dl-marked');
        dlBadgeEl.textContent = '';
      }

      const bmMatch = findBookmarkMatch({ site: 'kk', id: meta.id, title: meta.title });
      if (bmMatch) {
        coverWrapper.classList.add('eh-kk-bm-marked');
        bmBadgeEl.textContent = '★';
        bmBadgeEl.title = 'Bookmarked';
      } else {
        coverWrapper.classList.remove('eh-kk-bm-marked');
        bmBadgeEl.textContent = '';
      }

      if (barControls) {
        barControls.refreshButtons();
      }
    }

    function enhanceKoakumaCard(imgOrCover) {
      const link = imgOrCover.closest('a[href*="/g/"]');
      if (!link) return;

      const normInfo = normalizeKoakumaGalleryUrl(link.href);
      if (!normInfo) return;

      const cardEl =
        link.closest('article') ||
        link.closest('.group') ||
        link.parentElement?.parentElement ||
        link.parentElement;
      if (!cardEl || cardEl.dataset.ehKkBound === '1') return;

      const coverWrapper = link.querySelector('img')?.parentElement || link;
      if (!coverWrapper) return;

      cardEl.dataset.ehKkBound = '1';
      const meta = extractKoakumaCardMeta(cardEl, normInfo);
      const barControls = buildKoakumaHoverBar(meta);
      const { stackEl, dlBadgeEl, bmBadgeEl } = createCoverBadgeStack(
        'eh-kk-badge-stack',
        'eh-kk-dl-badge',
        'eh-kk-bm-badge'
      );

      coverWrapper.classList.add('eh-kk-card-host');
      coverWrapper.appendChild(stackEl);
      coverWrapper.appendChild(barControls.bar);

      const updateState = () =>
        applyKoakumaCardBadgeState(coverWrapper, dlBadgeEl, bmBadgeEl, meta, barControls);
      updateState();
      boundCards.add(updateState);

      let hoverPrefetchTimer = null;
      coverWrapper.addEventListener('mouseenter', () => {
        clearTimeout(hoverPrefetchTimer);
        hoverPrefetchTimer = setTimeout(() => {
          prefetchKoakumaSizes(meta).then((sizes) => {
            barControls.applySizes(sizes);
          });
        }, 250);
      });

      coverWrapper.addEventListener('mouseleave', () => {
        clearTimeout(hoverPrefetchTimer);
      });
    }

    function enhanceKoakumaDetailPage() {
      const normInfo = normalizeKoakumaGalleryUrl(window.location.href);
      if (
        !normInfo ||
        window.location.pathname.replace(/\/$/, '') !== new URL(normInfo.url).pathname
      ) {
        return;
      }

      if (document.querySelector('.eh-kk-inline-actions')) return;

      const titleEl = document.querySelector('h1');
      if (!titleEl) return;

      const title = (titleEl.textContent || '').trim();
      const artistLink = document.querySelector('a[href*="artist:"], a[href*="/artist/"]');
      const groupLink = document.querySelector('a[href*="group:"], a[href*="/group/"]');
      const tagAuthor = (artistLink?.textContent || groupLink?.textContent || '')
        .replace(/^artist:\s*/i, '')
        .replace(/^group:\s*/i, '')
        .trim();

      const meta = {
        id: normInfo.id,
        galleryUrl: normInfo.url,
        downloadUrl: `${normInfo.url}/download`,
        title,
        author: tagAuthor || parseAuthorFromTitle(title),
      };

      const urls = buildSearchUrls(meta.title, meta.author);
      const container = document.createElement('div');
      container.className = 'eh-kk-inline-actions';

      const errorEl = document.createElement('div');
      errorEl.className = 'eh-kk-error-note';

      const downloadGroup = document.createElement('div');
      downloadGroup.className = 'eh-kk-inline-group';

      const dlLabel = document.createElement('span');
      dlLabel.className = 'eh-kk-inline-label';
      dlLabel.textContent = 'Actions:';
      downloadGroup.appendChild(dlLabel);

      const origCtrl = createKoakumaQualityBtn('original', 'Original', meta, container, errorEl);
      const optCtrl = createKoakumaQualityBtn('optimized', 'Optimized', meta, container, errorEl);
      const starCtrl = createKoakumaStarToggleBtn(meta, false);

      const bmListBtn = document.createElement('button');
      bmListBtn.type = 'button';
      bmListBtn.className = 'eh-kk-btn';
      bmListBtn.textContent = '★ Bookmarks';
      bmListBtn.title = 'Open saved bookmarks list';
      stopEvent(bmListBtn);
      bmListBtn.addEventListener('click', openBookmarksModal);

      const ledgerBtn = document.createElement('button');
      ledgerBtn.type = 'button';
      ledgerBtn.className = 'eh-kk-btn';
      ledgerBtn.textContent = '⚙ Sync';
      ledgerBtn.title = 'Open NDJSON Ledgers & GitHub Sync settings';
      stopEvent(ledgerBtn);
      ledgerBtn.addEventListener('click', openLedgerSettingsModal);

      downloadGroup.appendChild(origCtrl.btn);
      downloadGroup.appendChild(optCtrl.btn);
      downloadGroup.appendChild(starCtrl.btn);
      downloadGroup.appendChild(bmListBtn);
      downloadGroup.appendChild(ledgerBtn);
      container.appendChild(downloadGroup);

      prefetchKoakumaSizes(meta).then((sizes) => {
        origCtrl.setSize(sizes.originalSize);
        optCtrl.setSize(sizes.optimizedSize);
      });

      const titleGroup = document.createElement('div');
      titleGroup.className = 'eh-kk-inline-group';

      const titleLabel = document.createElement('span');
      titleLabel.className = 'eh-kk-inline-label';
      titleLabel.textContent = 'Title:';
      titleGroup.appendChild(titleLabel);

      titleGroup.appendChild(
        createExternalLinkBtn('E-Hentai', urls.title.ehentai, `Search title "${meta.title}" on E-Hentai`)
      );
      titleGroup.appendChild(
        createExternalLinkBtn('ExHentai', urls.title.exhentai, `Search title "${meta.title}" on ExHentai`)
      );
      titleGroup.appendChild(
        createExternalLinkBtn(
          'Chaika',
          urls.title.chaika,
          `Search title "${meta.title || meta.author}" on panda.chaika.moe`
        )
      );
      container.appendChild(titleGroup);

      if (meta.author && urls.author) {
        const authorGroup = document.createElement('div');
        authorGroup.className = 'eh-kk-inline-group';

        const authorLabel = document.createElement('span');
        authorLabel.className = 'eh-kk-inline-label';
        authorLabel.textContent = `Author (${meta.author}):`;
        authorGroup.appendChild(authorLabel);

        authorGroup.appendChild(
          createExternalLinkBtn(
            'E-Hentai',
            urls.author.ehentai,
            `Search author "${meta.author}" on E-Hentai`,
            'author'
          )
        );
        authorGroup.appendChild(
          createExternalLinkBtn(
            'ExHentai',
            urls.author.exhentai,
            `Search author "${meta.author}" on ExHentai`,
            'author'
          )
        );
        authorGroup.appendChild(
          createExternalLinkBtn(
            'Koakuma',
            urls.author.koakuma,
            `Search author "${meta.author}" on Koakuma`,
            'author'
          )
        );
        authorGroup.appendChild(
          createExternalLinkBtn(
            'Chaika',
            urls.author.chaika,
            `Search author "${meta.author}" on panda.chaika.moe`,
            'author'
          )
        );
        container.appendChild(authorGroup);
      }

      container.appendChild(errorEl);

      const detailCoverImg = document.querySelector('main img[src*="/cover"], main img');
      const detailCoverHost = detailCoverImg?.parentElement;
      let detailDlBadgeEl = null;
      let detailBmBadgeEl = null;
      if (detailCoverHost) {
        detailCoverHost.classList.add('eh-kk-card-host');
        const badges = createCoverBadgeStack(
          'eh-kk-badge-stack',
          'eh-kk-dl-badge',
          'eh-kk-bm-badge'
        );
        detailDlBadgeEl = badges.dlBadgeEl;
        detailBmBadgeEl = badges.bmBadgeEl;
        detailCoverHost.appendChild(badges.stackEl);
      }

      const updateDetailState = () => {
        origCtrl.refreshState();
        optCtrl.refreshState();
        starCtrl.syncLabel();
        if (detailCoverHost && detailDlBadgeEl && detailBmBadgeEl) {
          applyKoakumaCardBadgeState(
            detailCoverHost,
            detailDlBadgeEl,
            detailBmBadgeEl,
            meta,
            null
          );
        }
      };

      updateDetailState();
      boundCards.add(updateDetailState);

      const downloadAnchor = Array.from(document.querySelectorAll('a[href*="/download"]')).find(
        (a) => normalizeKoakumaGalleryUrl(a.href)?.url === normInfo.url
      );

      if (downloadAnchor && downloadAnchor.parentElement) {
        downloadAnchor.parentElement.appendChild(container);
      } else if (titleEl.parentElement) {
        titleEl.parentElement.appendChild(container);
      }
    }

    subscribeLedgerChanges(() => {
      for (const refreshFn of boundCards) {
        refreshFn();
      }
    });

    function scanKoakuma(root = document) {
      root.querySelectorAll('a[href*="/g/"] img').forEach(enhanceKoakumaCard);
      enhanceKoakumaDetailPage();
    }

    scanKoakuma();

    const kkObserver = new MutationObserver(() => {
      scanKoakuma();
    });

    kkObserver.observe(document.body, { childList: true, subtree: true });
  }

  // =========================================================================
  // E-Hentai / ExHentai Integration (With Cover Blur, Star Bookmarks & Sync)
  // =========================================================================
  const GP_EXCHANGE_URL = 'https://e-hentai.org/exchange.php?t=gp';
  const BUY_AMOUNT_KGP = 10;
  const SHOW_DELAY_MS = 150;
  const HIDE_DELAY_MS = 240;
  const GP_CACHE_TTL_MS = 60 * 1000;
  const HATH_POLL_INTERVAL_MS = 1000;
  const HATH_MAX_WAIT_MS = 90 * 1000;
  const MINIMIZE_STORAGE_KEY = 'eh_archiver_popup_minimized';

  const galleryPageMatch = window.location.pathname.match(/^\/g\/(\d+)\/([0-9a-f]+)(?:\/|$)/i);
  const isGalleryDetailPage = Boolean(galleryPageMatch);

  const archiverCache = new Map();
  const archiverInFlight = new Map();
  const torrentCache = new Map();
  const torrentInFlight = new Map();
  const boundEhCovers = new Set();

  const exchangeState = {
    gpValue: null,
    gpText: 'Loading...',
    gpShortText: '...',
    creditsValue: null,
    creditsText: '...',
    lowestAskPrice: null,
    lowestAskVolume: null,
    buyForm: null,
    fetchedAt: 0,
    promise: null,
  };

  let activeGallery = null;
  let activeInfo = null;
  let activeTorrent = null;
  let isBusy = false;
  let isMinimized =
    isGalleryDetailPage && localStorage.getItem(MINIMIZE_STORAGE_KEY) === '1';
  let showTimer = null;
  let hideTimer = null;

  const ICONS = {
    globe: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.8"/><ellipse cx="8" cy="8" rx="2.6" ry="5.8"/><path d="M2.4 8h11.2"/></svg>`,
    user: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="5.2" r="2.7"/><path d="M2.8 13.8c.9-2.4 2.9-3.6 5.2-3.6s4.3 1.2 5.2 3.6"/></svg>`,
    coin: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.8v6.4M6.3 6.3c0-.8.7-1.3 1.7-1.3s1.7.5 1.7 1.3c0 .9-.8 1.2-1.7 1.5-.9.3-1.7.6-1.7 1.5 0 .8.7 1.4 1.7 1.4s1.7-.6 1.7-1.4"/></svg>`,
    refresh: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1"/><path d="M13.5 2.5v3h-3"/></svg>`,
    archive: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="3" rx="1"/><path d="M3 5.5v7.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5"/><path d="M6.5 8.5h3"/></svg>`,
    resample: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.6"/><circle cx="5.8" cy="6.2" r="1.1"/><path d="M2.5 11.8l3.3-3.2 2.4 2.2 2.2-2.1 3.1 3.1"/></svg>`,
    torrent: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 3v5a4 4 0 0 0 8 0V3"/><path d="M2.5 5.5h3M10.5 5.5h3"/></svg>`,
    search: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.2" cy="7.2" r="4.5"/><path d="M10.6 10.6L13.8 13.8"/></svg>`,
    external: `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 2.5h5v5"/><path d="M9.5 2.5L3 9"/></svg>`,
    alert: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11h.01"/></svg>`,
    coverPlaceholder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`,
    gear: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>`,
    starOutline: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8l1.85 3.75 4.15.6-3 2.92.71 4.13L8 11.25 4.29 13.2l.71-4.13-3-2.92 4.15-.6L8 1.8z"/></svg>`,
    starFilled: `<svg viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8l1.85 3.75 4.15.6-3 2.92.71 4.13L8 11.25 4.29 13.2l.71-4.13-3-2.92 4.15-.6L8 1.8z"/></svg>`,
  };

  GM_addStyle(`
    @keyframes ehPopupSpin {
      to { transform: rotate(360deg); }
    }

    @keyframes ehPopupShimmer {
      0% { background-position: -200% 0; }
      100% { background-position: 200% 0; }
    }

    @keyframes ehPopupStripe {
      0% { background-position: 0 0; }
      100% { background-position: 28px 0; }
    }

    .eh-dl-cover-host {
      position: relative !important;
    }

    .eh-dl-cover-host.eh-dl-marked img {
      filter: blur(5px) brightness(0.54) !important;
      transition: filter 0.2s ease !important;
    }

    .eh-dl-cover-host.eh-dl-marked:hover img {
      filter: none !important;
    }

    .eh-dl-badge-stack {
      position: absolute;
      top: 5px;
      left: 5px;
      z-index: 25;
      display: flex;
      align-items: center;
      gap: 4px;
      pointer-events: none;
    }

    .eh-dl-cover-badge {
      display: none;
      align-items: center;
      padding: 2px 6px;
      border-radius: 5px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
      font-size: 10px;
      font-weight: 700;
      color: #dcfce7;
      background: rgba(20, 83, 45, 0.92);
      border: 1px solid rgba(74, 222, 128, 0.55);
      box-shadow: 0 3px 10px rgba(0, 0, 0, 0.65);
    }

    .eh-dl-cover-host.eh-dl-marked .eh-dl-cover-badge {
      display: inline-flex;
    }

    .eh-bm-cover-badge {
      display: none;
      align-items: center;
      padding: 2px 6px;
      border-radius: 5px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
      font-size: 10.5px;
      font-weight: 700;
      line-height: 1.2;
      color: #fef08a;
      background: rgba(113, 63, 18, 0.92);
      border: 1px solid rgba(250, 204, 21, 0.65);
      box-shadow: 0 3px 10px rgba(0, 0, 0, 0.65);
    }

    .eh-dl-cover-host.eh-bm-marked .eh-bm-cover-badge {
      display: inline-flex;
    }

    #eh-archiver-popup,
    #eh-archiver-popup * {
      box-sizing: border-box;
    }

    #eh-archiver-popup {
      position: fixed;
      z-index: 999999;
      width: 600px;
      max-width: calc(100vw - 24px);
      background: rgba(16, 18, 24, 0.96);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 14px;
      box-shadow:
        0 24px 56px rgba(0, 0, 0, 0.84),
        0 0 0 1px rgba(0, 0, 0, 0.5),
        inset 0 1px 0 rgba(255, 255, 255, 0.08);
      padding: 14px;
      display: none;
      flex-direction: row;
      align-items: stretch;
      gap: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.4;
      color: #f1f5f9;
      text-align: left;
      overflow: hidden;
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      opacity: 0;
      transform: scale(0.975);
      transition: opacity 0.14s cubic-bezier(0.16, 1, 0.3, 1), transform 0.14s cubic-bezier(0.16, 1, 0.3, 1);
    }

    #eh-archiver-popup.eh-visible {
      display: flex;
      opacity: 1;
      transform: scale(1);
    }

    #eh-archiver-popup.eh-gallery-docked {
      top: 14px !important;
      right: 14px !important;
      left: auto !important;
    }

    .eh-popup-ambient-bg {
      position: absolute;
      inset: -24px;
      background-size: cover;
      background-position: center;
      filter: blur(28px) saturate(1.35) brightness(0.32);
      opacity: 0.42;
      pointer-events: none;
      z-index: 0;
      transition: opacity 0.25s ease;
    }

    #eh-archiver-popup::after {
      content: "";
      position: absolute;
      inset: 0;
      background: linear-gradient(145deg, rgba(16, 18, 24, 0.72) 0%, rgba(13, 15, 20, 0.92) 100%);
      pointer-events: none;
      z-index: 0;
    }

    #eh-archiver-popup > *:not(.eh-popup-ambient-bg) {
      position: relative;
      z-index: 1;
    }

    #eh-archiver-popup.eh-minimized {
      width: auto;
      max-width: min(440px, calc(100vw - 24px));
      padding: 7px 10px 7px 12px;
      border-radius: 999px;
      gap: 10px;
      align-items: center;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-cover-col,
    #eh-archiver-popup.eh-minimized .eh-popup-meta-row,
    #eh-archiver-popup.eh-minimized .eh-popup-bookmark-btn,
    #eh-archiver-popup.eh-minimized .eh-popup-wallet-card,
    #eh-archiver-popup.eh-minimized .eh-popup-actions-group,
    #eh-archiver-popup.eh-minimized .eh-popup-search-section,
    #eh-archiver-popup.eh-minimized .eh-popup-status,
    #eh-archiver-popup.eh-minimized .eh-popup-settings-btn,
    #eh-archiver-popup.eh-minimized .eh-popup-bookmarks-btn {
      display: none !important;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-main-col {
      gap: 0;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-header-row {
      align-items: center;
      gap: 8px;
    }

    .eh-popup-mini-dot {
      display: none;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.75);
      flex-shrink: 0;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-mini-dot {
      display: inline-block;
    }

    .eh-popup-mini-gp {
      display: none;
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: #fbbf24;
      background: rgba(251, 191, 36, 0.12);
      border: 1px solid rgba(251, 191, 36, 0.28);
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
      flex-shrink: 0;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-mini-gp {
      display: inline-flex;
      align-items: center;
    }

    .eh-popup-cover-col {
      position: relative;
      width: 168px;
      min-height: 256px;
      flex-shrink: 0;
      border-radius: 9px;
      overflow: hidden;
      background: #1a1d26;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      text-decoration: none !important;
    }

    .eh-popup-cover-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      transition: transform 0.22s ease;
    }

    .eh-popup-cover-col:hover .eh-popup-cover-img {
      transform: scale(1.035);
    }

    .eh-popup-cover-overlay {
      position: absolute;
      inset: auto 0 0 0;
      padding: 18px 7px 6px;
      background: linear-gradient(to top, rgba(10, 12, 16, 0.9) 0%, transparent 100%);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      pointer-events: none;
    }

    .eh-popup-gid-badge {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 600;
      color: #cbd5e1;
      background: rgba(15, 18, 25, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.14);
      padding: 1px 5px;
      border-radius: 4px;
      backdrop-filter: blur(4px);
    }

    .eh-popup-cover-placeholder {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 11px;
      color: #64748b;
      text-align: center;
      padding: 12px;
    }

    .eh-popup-cover-placeholder svg {
      width: 26px;
      height: 26px;
      opacity: 0.65;
    }

    .eh-popup-main-col {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 9px;
    }

    .eh-popup-header-wrap {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .eh-popup-header-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }

    .eh-popup-header-controls {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .eh-popup-title {
      font-size: 13.5px;
      font-weight: 600;
      color: #f8fafc !important;
      line-height: 1.32;
      text-decoration: none !important;
      cursor: pointer;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
      transition: color 0.14s ease;
    }

    .eh-popup-title:hover {
      color: #7dd3fc !important;
      text-decoration: underline !important;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-title {
      -webkit-line-clamp: 1;
      max-width: 220px;
      font-size: 12px;
    }

    .eh-popup-meta-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      min-width: 0;
    }

    .eh-popup-lang-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      padding: 2px 7px;
      border-radius: 5px;
      font-size: 11px;
      font-weight: 600;
      color: #ddd6fe;
      background: rgba(139, 92, 246, 0.14);
      border: 1px solid rgba(167, 139, 250, 0.3);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .eh-popup-lang-chip svg {
      width: 11px;
      height: 11px;
      flex-shrink: 0;
      color: #c4b5fd;
    }

    .eh-popup-lang-type {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #f5d0fe;
      background: rgba(192, 132, 252, 0.24);
      border: 1px solid rgba(216, 180, 254, 0.32);
      padding: 0 4px;
      border-radius: 3px;
      line-height: 1.35;
    }

    .eh-popup-author-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      min-width: 0;
      padding: 2px 7px;
      border-radius: 5px;
      font-size: 11px;
      font-weight: 600;
      color: #bae6fd;
      background: rgba(56, 189, 248, 0.11);
      border: 1px solid rgba(56, 189, 248, 0.24);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-popup-author-chip svg {
      width: 11px;
      height: 11px;
      flex-shrink: 0;
      opacity: 0.85;
    }

    .eh-popup-author-chip span {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-popup-bookmark-btn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      width: 100%;
      min-height: 38px;
      padding: 9px 12px;
      border-radius: 9px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 700;
      line-height: 1.25;
      color: #fef08a;
      background: rgba(250, 204, 21, 0.09);
      border: 1px solid rgba(250, 204, 21, 0.3);
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.12s ease, box-shadow 0.14s ease;
    }

    .eh-popup-bookmark-btn:hover {
      background: rgba(250, 204, 21, 0.17);
      border-color: rgba(250, 204, 21, 0.56);
      color: #fef9c3;
      transform: translateY(-0.5px);
      box-shadow: 0 4px 12px rgba(234, 179, 8, 0.14);
    }

    .eh-popup-bookmark-btn:active {
      transform: translateY(0);
    }

    .eh-popup-bookmark-btn.eh-is-starred {
      color: #fef9c3;
      background: linear-gradient(135deg, rgba(161, 98, 7, 0.78), rgba(113, 63, 18, 0.9));
      border-color: rgba(250, 204, 21, 0.78);
      box-shadow: 0 4px 14px rgba(234, 179, 8, 0.2);
    }

    .eh-popup-bookmark-btn.eh-is-starred:hover {
      background: linear-gradient(135deg, rgba(180, 110, 10, 0.88), rgba(133, 77, 14, 0.95));
      border-color: #fde047;
    }

    .eh-popup-bookmark-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .eh-popup-bookmark-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      color: #facc15;
      flex-shrink: 0;
    }

    .eh-popup-bookmark-icon svg {
      width: 16px;
      height: 16px;
    }

    .eh-popup-bookmark-hint {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 5px;
      color: #fde68a;
      background: rgba(250, 204, 21, 0.12);
      border: 1px solid rgba(250, 204, 21, 0.24);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .eh-popup-bookmark-btn.eh-is-starred .eh-popup-bookmark-hint {
      color: #fef9c3;
      background: rgba(254, 240, 138, 0.16);
      border-color: rgba(254, 240, 138, 0.36);
    }

    .eh-popup-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      cursor: pointer;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #cbd5e1;
      border-radius: 6px;
      font-size: 14px;
      font-weight: 600;
      line-height: 1;
      padding: 0;
      flex-shrink: 0;
      user-select: none;
      transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
    }

    .eh-popup-icon-btn svg {
      width: 13px;
      height: 13px;
    }

    .eh-popup-icon-btn:hover {
      background: rgba(255, 255, 255, 0.14);
      border-color: rgba(255, 255, 255, 0.28);
      color: #ffffff;
    }

    .eh-popup-bookmarks-btn {
      color: #fde047;
    }

    .eh-popup-minimize-btn {
      display: none;
    }

    #eh-archiver-popup.eh-gallery-docked .eh-popup-minimize-btn {
      display: inline-flex;
    }

    #eh-archiver-popup.eh-minimized .eh-popup-minimize-btn {
      border-radius: 999px;
      width: 22px;
      height: 22px;
    }

    .eh-popup-wallet-card {
      display: flex;
      flex-direction: column;
      gap: 7px;
      background: linear-gradient(135deg, rgba(251, 191, 36, 0.09) 0%, rgba(30, 35, 48, 0.72) 100%);
      border: 1px solid rgba(251, 191, 36, 0.26);
      border-radius: 9px;
      padding: 8px 10px;
    }

    .eh-popup-wallet-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .eh-popup-gp-cluster {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      font-size: 13px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: #fbbf24;
    }

    .eh-popup-gp-cluster svg {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      color: #fbbf24;
    }

    .eh-popup-gp-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .eh-popup-gp-refresh {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      cursor: pointer;
      color: #fcd34d;
      background: rgba(251, 191, 36, 0.1);
      border: 1px solid rgba(251, 191, 36, 0.22);
      border-radius: 5px;
      user-select: none;
      flex-shrink: 0;
      transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
    }

    .eh-popup-gp-refresh svg {
      width: 12px;
      height: 12px;
    }

    .eh-popup-gp-refresh:hover {
      background: rgba(251, 191, 36, 0.22);
      border-color: rgba(251, 191, 36, 0.45);
      color: #ffffff;
    }

    .eh-popup-gp-refresh.eh-spinning svg {
      animation: ehPopupSpin 0.7s linear infinite;
    }

    .eh-popup-credits-pill {
      font-size: 11.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: #cbd5e1;
      background: rgba(15, 18, 25, 0.55);
      border: 1px solid rgba(255, 255, 255, 0.1);
      padding: 2px 7px;
      border-radius: 5px;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .eh-popup-wallet-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 7px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }

    .eh-popup-market-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
      font-size: 11.5px;
      color: #94a3b8;
      line-height: 1.25;
    }

    .eh-popup-market-price {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-popup-market-price strong {
      color: #4ade80;
      font-weight: 700;
    }

    .eh-popup-buy-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 9px;
      border-radius: 6px;
      border: 1px solid rgba(56, 189, 248, 0.45);
      background: linear-gradient(135deg, rgba(14, 116, 144, 0.72), rgba(3, 105, 161, 0.82));
      color: #f0f9ff;
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      line-height: 1.2;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      transition: all 0.14s ease;
    }

    .eh-popup-buy-btn:hover:not(:disabled) {
      background: linear-gradient(135deg, rgba(2, 132, 199, 0.88), rgba(3, 105, 161, 0.96));
      border-color: #7dd3fc;
      color: #ffffff;
      transform: translateY(-0.5px);
      box-shadow: 0 4px 12px rgba(2, 132, 199, 0.3);
    }

    .eh-popup-buy-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .eh-popup-buy-btn.eh-insufficient {
      background: rgba(127, 29, 29, 0.45);
      border-color: rgba(248, 113, 113, 0.5);
      color: #fecaca;
    }

    .eh-popup-buy-btn.eh-success {
      background: rgba(20, 83, 45, 0.85);
      border-color: #4ade80;
      color: #dcfce7;
    }

    .eh-popup-buy-cost {
      font-size: 11px;
      font-weight: 500;
      color: #bae6fd;
      padding-left: 5px;
      border-left: 1px solid rgba(255, 255, 255, 0.22);
    }

    .eh-popup-buy-btn.eh-insufficient .eh-popup-buy-cost {
      color: #fca5a5;
    }

    .eh-popup-actions-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .eh-popup-btn {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      width: 100%;
      padding: 8px 11px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 8px;
      background: rgba(30, 34, 44, 0.82);
      color: #f1f5f9;
      font-family: inherit;
      font-size: 12.5px;
      line-height: 1.25;
      cursor: pointer;
      overflow: hidden;
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease, box-shadow 0.14s ease;
    }

    .eh-popup-btn:hover:not(:disabled) {
      background: rgba(44, 50, 64, 0.94);
      border-color: rgba(148, 163, 184, 0.45);
      transform: translateY(-0.5px);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
    }

    .eh-popup-btn:active:not(:disabled) {
      transform: translateY(0);
    }

    .eh-popup-btn:disabled {
      opacity: 0.56;
      cursor: not-allowed;
    }

    .eh-popup-btn.eh-torrent-btn {
      background: rgba(22, 38, 33, 0.78);
      border-color: rgba(52, 211, 153, 0.24);
    }

    .eh-popup-btn.eh-torrent-btn:hover:not(:disabled) {
      background: rgba(28, 52, 44, 0.92);
      border-color: rgba(52, 211, 153, 0.52);
    }

    .eh-popup-btn.eh-insufficient {
      border-color: rgba(248, 113, 113, 0.48);
      background: rgba(55, 24, 28, 0.65);
    }

    .eh-popup-btn.eh-success {
      border-color: #4ade80 !important;
      background: rgba(20, 83, 45, 0.85) !important;
      color: #dcfce7 !important;
    }

    .eh-popup-btn.eh-working {
      opacity: 0.92 !important;
      border-color: rgba(56, 189, 248, 0.55);
      background-image: linear-gradient(
        -45deg,
        rgba(56, 189, 248, 0.12) 25%,
        transparent 25%,
        transparent 50%,
        rgba(56, 189, 248, 0.12) 50%,
        rgba(56, 189, 248, 0.12) 75%,
        transparent 75%,
        transparent
      );
      background-size: 28px 28px;
      animation: ehPopupStripe 0.9s linear infinite;
    }

    .eh-popup-btn-left {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .eh-popup-btn-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      color: #94a3b8;
      flex-shrink: 0;
    }

    .eh-popup-btn:hover:not(:disabled) .eh-popup-btn-icon {
      color: #e2e8f0;
    }

    .eh-torrent-btn .eh-popup-btn-icon {
      color: #34d399;
    }

    .eh-popup-btn-label {
      font-weight: 600;
      color: #f8fafc;
      white-space: nowrap;
    }

    .eh-popup-btn-sub {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #94a3b8;
      background: rgba(255, 255, 255, 0.06);
      padding: 1px 5px;
      border-radius: 4px;
      white-space: nowrap;
    }

    .eh-popup-btn-done-tag {
      font-size: 10px;
      font-weight: 700;
      color: #4ade80;
      background: rgba(74, 222, 128, 0.14);
      border: 1px solid rgba(74, 222, 128, 0.35);
      padding: 0 5px;
      border-radius: 4px;
    }

    .eh-popup-btn-right {
      display: flex;
      align-items: center;
      gap: 6px;
      font-variant-numeric: tabular-nums;
      min-width: 0;
    }

    .eh-popup-pill {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 5px;
      white-space: nowrap;
    }

    .eh-pill-free {
      color: #4ade80;
      background: rgba(74, 222, 128, 0.14);
      border: 1px solid rgba(74, 222, 128, 0.28);
    }

    .eh-pill-cost {
      color: #fbbf24;
      background: rgba(251, 191, 36, 0.13);
      border: 1px solid rgba(251, 191, 36, 0.28);
    }

    .eh-pill-danger {
      color: #fca5a5;
      background: rgba(248, 113, 113, 0.16);
      border: 1px solid rgba(248, 113, 113, 0.34);
    }

    .eh-pill-seeds {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      color: #6ee7b7;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.28);
    }

    .eh-seed-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #34d399;
    }

    .eh-popup-size-text {
      font-size: 11.5px;
      font-weight: 500;
      color: #94a3b8;
      white-space: nowrap;
    }

    .eh-popup-btn-status-text {
      font-size: 11.5px;
      font-weight: 600;
      color: #cbd5e1;
      white-space: nowrap;
    }

    .eh-popup-skeleton {
      display: inline-block;
      width: 72px;
      height: 14px;
      border-radius: 4px;
      background: linear-gradient(
        90deg,
        rgba(255, 255, 255, 0.06) 25%,
        rgba(255, 255, 255, 0.14) 50%,
        rgba(255, 255, 255, 0.06) 75%
      );
      background-size: 200% 100%;
      animation: ehPopupShimmer 1.3s ease-in-out infinite;
    }

    .eh-popup-search-section {
      display: flex;
      flex-direction: column;
      gap: 5px;
      padding-top: 7px;
      border-top: 1px solid rgba(255, 255, 255, 0.09);
    }

    .eh-popup-search-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .eh-popup-search-label {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      color: #94a3b8;
      width: 78px;
      flex-shrink: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-popup-search-label svg {
      width: 11px;
      height: 11px;
      flex-shrink: 0;
      opacity: 0.75;
    }

    .eh-popup-search-label span {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .eh-popup-search-links {
      flex: 1;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px;
      min-width: 0;
    }

    .eh-popup-search-link {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      padding: 4px 5px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.11);
      background: rgba(26, 30, 39, 0.85);
      color: #cbd5e1 !important;
      font-size: 11px;
      font-weight: 600;
      text-decoration: none !important;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.12s ease;
    }

    .eh-popup-search-link svg {
      width: 9px;
      height: 9px;
      opacity: 0;
      margin-left: -4px;
      transition: opacity 0.14s ease, margin-left 0.14s ease;
      flex-shrink: 0;
    }

    .eh-popup-search-link:hover {
      background: rgba(46, 52, 67, 0.96);
      border-color: rgba(148, 163, 184, 0.45);
      color: #ffffff !important;
      transform: translateY(-0.5px);
    }

    .eh-popup-search-link:hover svg {
      opacity: 0.8;
      margin-left: 0;
    }

    .eh-popup-search-link.eh-author-link {
      background: rgba(23, 39, 61, 0.78);
      border-color: rgba(56, 189, 248, 0.24);
      color: #bae6fd !important;
    }

    .eh-popup-search-link.eh-author-link:hover {
      background: rgba(30, 56, 89, 0.95);
      border-color: rgba(125, 211, 252, 0.55);
      color: #ffffff !important;
    }

    .eh-popup-status {
      display: none;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 9px;
      border-radius: 7px;
      background: rgba(127, 29, 29, 0.42);
      border: 1px solid rgba(248, 113, 113, 0.42);
      font-size: 11.5px;
      color: #fecaca;
      line-height: 1.35;
      word-break: break-word;
    }

    .eh-popup-status.eh-status-visible {
      display: flex;
    }

    .eh-popup-status-body {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      min-width: 0;
    }

    .eh-popup-status-body svg {
      width: 14px;
      height: 14px;
      color: #f87171;
      flex-shrink: 0;
      margin-top: 1px;
    }

    .eh-popup-status-close {
      background: none;
      border: none;
      color: #fca5a5;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
      flex-shrink: 0;
      opacity: 0.8;
    }

    .eh-popup-status-close:hover {
      opacity: 1;
      color: #ffffff;
    }
  `);

  function gmRequest({ method = 'GET', url, data = null, headers = {}, timeout = 30000 }) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        data,
        headers,
        timeout,
        onload: (res) => {
          if (res.status >= 200 && res.status < 400) {
            resolve({
              text: res.responseText,
              finalUrl: res.finalUrl || url,
            });
          } else {
            reject(new Error(`HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ''}`));
          }
        },
        onerror: (err) => {
          const detail = err?.error || err?.statusText || '';
          reject(new Error(detail ? `Network error: ${detail}` : 'Network error'));
        },
        ontimeout: () => reject(new Error('Request timed out')),
      });
    });
  }

  function extractCoverUrl(container) {
    if (!container) return '';

    const img = container.querySelector('img');
    if (img) {
      const src =
        img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || '';
      if (src && !src.startsWith('data:image/gif')) {
        return src;
      }
    }

    const bgTargets = [container, ...Array.from(container.querySelectorAll('div, a, span'))];
    for (const el of bgTargets) {
      const bg = el.style?.backgroundImage || window.getComputedStyle(el).backgroundImage || '';
      const match = bg.match(/url\(["']?([^"')]+)["']?\)/i);
      if (match && match[1] && !match[1].startsWith('data:image/gif')) {
        return match[1];
      }
    }

    return '';
  }

  function titleCaseWords(str) {
    return str.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }

  function parseLanguageFromTags(rawTags, fallbackBaseLang = '') {
    const langs = [];
    const types = [];

    for (const raw of rawTags) {
      const clean = raw.trim().toLowerCase();
      if (!clean) continue;

      if (clean === 'translated' || clean === 'tr') {
        if (!types.includes('Translated')) types.push('Translated');
      } else if (clean === 'rewrite' || clean === 'rw') {
        if (!types.includes('Rewrite')) types.push('Rewrite');
      } else {
        const formatted = titleCaseWords(clean);
        if (!langs.includes(formatted)) langs.push(formatted);
      }
    }

    if (langs.length === 0) {
      langs.push(fallbackBaseLang || 'Japanese');
    }

    return {
      language: langs.join(' / '),
      langType: types.join(' · '),
    };
  }

  function parseLanguageFromTitle(title) {
    if (!title) {
      return { language: 'Japanese', langType: '' };
    }

    const langs = [];
    const types = [];
    const bracketMatches = Array.from(title.matchAll(/[\[\(]([^\]\)]+)[\]\)]/g)).map((m) =>
      m[1].trim()
    );

    const langRules = [
      { re: /\benglish\b/i, label: 'English' },
      { re: /\bchinese\b|中国翻訳|漢化|汉化/i, label: 'Chinese' },
      { re: /\bkorean\b|韓国語|번역/i, label: 'Korean' },
      { re: /\bspanish\b|español/i, label: 'Spanish' },
      { re: /\bfrench\b|français/i, label: 'French' },
      { re: /\bgerman\b|deutsch/i, label: 'German' },
      { re: /\brussian\b|русский/i, label: 'Russian' },
      { re: /\bportuguese\b|português/i, label: 'Portuguese' },
      { re: /\bitalian\b|italiano/i, label: 'Italian' },
      { re: /\bvietnamese\b/i, label: 'Vietnamese' },
      { re: /\bthai\b/i, label: 'Thai' },
      { re: /\bindonesian\b/i, label: 'Indonesian' },
      { re: /\bjapanese\b|日本語/i, label: 'Japanese' },
      { re: /\bspeechless\b/i, label: 'Speechless' },
    ];

    for (const token of bracketMatches) {
      for (const rule of langRules) {
        if (rule.re.test(token) && !langs.includes(rule.label)) {
          langs.push(rule.label);
        }
      }
      if (/\btranslated\b|翻訳|漢化|汉化|번역/i.test(token) && !types.includes('Translated')) {
        types.push('Translated');
      }
      if (/\brewrite\b/i.test(token) && !types.includes('Rewrite')) {
        types.push('Rewrite');
      }
    }

    if (langs.length === 0) {
      langs.push('Japanese');
    }

    return {
      language: langs.join(' / '),
      langType: types.join(' · '),
    };
  }

  function extractCardTagLanguage(card, title) {
    const langNodes = Array.from(
      card.querySelectorAll('.gt[title^="language:"], .gtl[title^="language:"]')
    );
    if (langNodes.length > 0) {
      const tags = langNodes.map((n) =>
        (n.getAttribute('title') || '').replace(/^language:\s*/i, '').trim()
      );
      return parseLanguageFromTags(tags);
    }
    return parseLanguageFromTitle(title);
  }

  function extractGalleryDetailLanguage(title) {
    let gddBaseLang = '';
    let gddType = '';

    for (const row of Array.from(document.querySelectorAll('#gdd tr'))) {
      const label = (row.querySelector('.gdt1')?.textContent || '').trim().toLowerCase();
      if (label === 'language:') {
        const valCell = row.querySelector('.gdt2');
        if (valCell) {
          const rawVal = valCell.textContent.replace(/\u00a0/g, ' ').trim();
          const hasTr = /\bTR\b/i.test(rawVal) || Boolean(valCell.querySelector('.halp'));
          const cleanedLang = rawVal.replace(/\bTR\b/gi, '').trim();
          if (cleanedLang) gddBaseLang = cleanedLang;
          if (hasTr) gddType = 'Translated';
        }
        break;
      }
    }

    for (const row of Array.from(document.querySelectorAll('#taglist tr'))) {
      const label = (row.querySelector('td.tc')?.textContent || '').trim().toLowerCase();
      if (label === 'language:') {
        const tags = Array.from(row.querySelectorAll('td:not(.tc) a'))
          .map((a) => (a.textContent || '').trim())
          .filter(Boolean);
        if (tags.length > 0) {
          const parsed = parseLanguageFromTags(tags, gddBaseLang);
          if (!parsed.langType && gddType) {
            parsed.langType = gddType;
          }
          return parsed;
        }
      }
    }

    if (gddBaseLang) {
      return {
        language: gddBaseLang,
        langType: gddType,
      };
    }

    return parseLanguageFromTitle(title);
  }

  const popup = document.createElement('div');
  popup.id = 'eh-archiver-popup';
  popup.innerHTML = `
    <div class="eh-popup-ambient-bg"></div>
    <a class="eh-popup-cover-col" target="_blank" rel="noopener noreferrer" title="Open gallery">
      <img class="eh-popup-cover-img" alt="Cover" style="display:none;" />
      <div class="eh-popup-cover-placeholder">
        ${ICONS.coverPlaceholder}
        <span>No Cover</span>
      </div>
      <div class="eh-popup-cover-overlay">
        <span class="eh-popup-gid-badge">#0</span>
      </div>
    </a>
    <div class="eh-popup-main-col">
      <div class="eh-popup-header-wrap">
        <div class="eh-popup-header-row">
          <span class="eh-popup-mini-dot"></span>
          <a class="eh-popup-title" target="_blank" rel="noopener noreferrer"></a>
          <span class="eh-popup-mini-gp" title="Current GP Balance">GP: ...</span>
          <div class="eh-popup-header-controls">
            <button type="button" class="eh-popup-icon-btn eh-popup-bookmarks-btn" title="View Saved Bookmarks">${ICONS.starFilled}</button>
            <button type="button" class="eh-popup-icon-btn eh-popup-settings-btn" title="NDJSON Ledgers & GitHub Sync">${ICONS.gear}</button>
            <button type="button" class="eh-popup-icon-btn eh-popup-minimize-btn" title="Minimize / Expand">−</button>
          </div>
        </div>
        <div class="eh-popup-meta-row">
          <span class="eh-popup-lang-chip" title="Gallery Language">
            ${ICONS.globe}
            <span class="eh-popup-lang-name">Japanese</span>
            <span class="eh-popup-lang-type" style="display:none;"></span>
          </span>
          <span class="eh-popup-author-chip" style="display:none;">
            ${ICONS.user}
            <span class="eh-popup-author-name"></span>
          </span>
        </div>
      </div>

      <button type="button" class="eh-popup-bookmark-btn" data-action="toggle-bookmark" title="Bookmark this gallery (auto-removes when downloaded)">
        <span class="eh-popup-bookmark-left">
          <span class="eh-popup-bookmark-icon eh-star-icon-slot">${ICONS.starOutline}</span>
          <span class="eh-star-label-slot">Bookmark Gallery</span>
        </span>
        <span class="eh-popup-bookmark-hint eh-star-hint-slot">Save for later</span>
      </button>

      <div class="eh-popup-wallet-card">
        <div class="eh-popup-wallet-top">
          <div class="eh-popup-gp-cluster">
            ${ICONS.coin}
            <span class="eh-popup-gp-text">GP: Loading...</span>
            <span class="eh-popup-gp-refresh" title="Refresh GP & Market Price">${ICONS.refresh}</span>
          </div>
          <span class="eh-popup-credits-pill">Credits: ...</span>
        </div>
        <div class="eh-popup-wallet-bottom">
          <div class="eh-popup-market-info">
            <span class="eh-popup-market-price">Lowest Ask: <strong>...</strong></span>
          </div>
          <button type="button" class="eh-popup-buy-btn" data-action="buy-kgp" disabled>
            <span class="eh-popup-buy-label">+${BUY_AMOUNT_KGP} kGP</span>
            <span class="eh-popup-buy-cost">...</span>
          </button>
        </div>
      </div>

      <div class="eh-popup-actions-group">
        <button type="button" class="eh-popup-btn" data-type="org"></button>
        <button type="button" class="eh-popup-btn" data-type="res"></button>
        <button type="button" class="eh-popup-btn eh-torrent-btn" data-action="torrent"></button>
      </div>

      <div class="eh-popup-search-section">
        <div class="eh-popup-search-row" data-search-row="title">
          <span class="eh-popup-search-label" title="Search by Title">
            ${ICONS.search}
            <span>Title</span>
          </span>
          <div class="eh-popup-search-links">
            <a class="eh-popup-search-link" data-search="title-eh" target="_blank" rel="noopener noreferrer"><span>E-H</span>${ICONS.external}</a>
            <a class="eh-popup-search-link" data-search="title-exh" target="_blank" rel="noopener noreferrer"><span>ExH</span>${ICONS.external}</a>
            <a class="eh-popup-search-link" data-search="title-koakuma" target="_blank" rel="noopener noreferrer"><span>Koakuma</span>${ICONS.external}</a>
            <a class="eh-popup-search-link" data-search="title-chaika" target="_blank" rel="noopener noreferrer"><span>Chaika</span>${ICONS.external}</a>
          </div>
        </div>
        <div class="eh-popup-search-row" data-search-row="author" style="display:none;">
          <span class="eh-popup-search-label" data-author-label>
            ${ICONS.user}
            <span data-author-label-text>Author</span>
          </span>
          <div class="eh-popup-search-links">
            <a class="eh-popup-search-link eh-author-link" data-search="author-eh" target="_blank" rel="noopener noreferrer"><span>E-H</span>${ICONS.external}</a>
            <a class="eh-popup-search-link eh-author-link" data-search="author-exh" target="_blank" rel="noopener noreferrer"><span>ExH</span>${ICONS.external}</a>
            <a class="eh-popup-search-link eh-author-link" data-search="author-koakuma" target="_blank" rel="noopener noreferrer"><span>Koakuma</span>${ICONS.external}</a>
            <a class="eh-popup-search-link eh-author-link" data-search="author-chaika" target="_blank" rel="noopener noreferrer"><span>Chaika</span>${ICONS.external}</a>
          </div>
        </div>
      </div>

      <div class="eh-popup-status">
        <div class="eh-popup-status-body">
          ${ICONS.alert}
          <span class="eh-popup-status-text"></span>
        </div>
        <button type="button" class="eh-popup-status-close" title="Dismiss">×</button>
      </div>
    </div>
  `;
  document.body.appendChild(popup);

  const ambientBgEl = popup.querySelector('.eh-popup-ambient-bg');
  const coverLinkEl = popup.querySelector('.eh-popup-cover-col');
  const coverImgEl = popup.querySelector('.eh-popup-cover-img');
  const coverPlaceholderEl = popup.querySelector('.eh-popup-cover-placeholder');
  const gidBadgeEl = popup.querySelector('.eh-popup-gid-badge');
  const titleEl = popup.querySelector('.eh-popup-title');
  const miniGpEl = popup.querySelector('.eh-popup-mini-gp');
  const bookmarksBtn = popup.querySelector('.eh-popup-bookmarks-btn');
  const settingsBtn = popup.querySelector('.eh-popup-settings-btn');
  const minimizeBtn = popup.querySelector('.eh-popup-minimize-btn');
  const langChipEl = popup.querySelector('.eh-popup-lang-chip');
  const langNameEl = popup.querySelector('.eh-popup-lang-name');
  const langTypeEl = popup.querySelector('.eh-popup-lang-type');
  const authorChipEl = popup.querySelector('.eh-popup-author-chip');
  const authorNameEl = popup.querySelector('.eh-popup-author-name');
  const starChipBtn = popup.querySelector('[data-action="toggle-bookmark"]');
  const starIconSlot = starChipBtn.querySelector('.eh-star-icon-slot');
  const starLabelSlot = starChipBtn.querySelector('.eh-star-label-slot');
  const starHintSlot = starChipBtn.querySelector('.eh-star-hint-slot');
  const gpTextEl = popup.querySelector('.eh-popup-gp-text');
  const gpRefreshEl = popup.querySelector('.eh-popup-gp-refresh');
  const marketPriceEl = popup.querySelector('.eh-popup-market-price');
  const creditsTextEl = popup.querySelector('.eh-popup-credits-pill');
  const btnBuyKgp = popup.querySelector('[data-action="buy-kgp"]');
  const btnOrg = popup.querySelector('[data-type="org"]');
  const btn1280 = popup.querySelector('[data-type="res"]');
  const btnTorrent = popup.querySelector('[data-action="torrent"]');
  const linkTitleEh = popup.querySelector('[data-search="title-eh"]');
  const linkTitleExh = popup.querySelector('[data-search="title-exh"]');
  const linkTitleKoakuma = popup.querySelector('[data-search="title-koakuma"]');
  const linkTitleChaika = popup.querySelector('[data-search="title-chaika"]');
  const authorSearchRow = popup.querySelector('[data-search-row="author"]');
  const authorSearchLabel = popup.querySelector('[data-author-label]');
  const authorSearchLabelText = popup.querySelector('[data-author-label-text]');
  const linkAuthorEh = popup.querySelector('[data-search="author-eh"]');
  const linkAuthorExh = popup.querySelector('[data-search="author-exh"]');
  const linkAuthorKoakuma = popup.querySelector('[data-search="author-koakuma"]');
  const linkAuthorChaika = popup.querySelector('[data-search="author-chaika"]');
  const statusEl = popup.querySelector('.eh-popup-status');
  const statusTextEl = popup.querySelector('.eh-popup-status-text');
  const statusCloseBtn = popup.querySelector('.eh-popup-status-close');

  bookmarksBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openBookmarksModal();
  });

  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openLedgerSettingsModal();
  });

  function updatePopupStarState() {
    if (!activeGallery) return;
    const bmMatch = findBookmarkMatch({
      site: 'eh',
      id: activeGallery.gid,
      title: activeGallery.title,
      titleJp: activeGallery.titleJp || '',
    });

    if (bmMatch) {
      starChipBtn.classList.add('eh-is-starred');
      starIconSlot.innerHTML = ICONS.starFilled;
      starLabelSlot.textContent = 'Bookmarked';
      starHintSlot.textContent = 'Saved · Auto-clears on DL';
      starChipBtn.title = 'Bookmarked — Click to remove bookmark';
    } else {
      starChipBtn.classList.remove('eh-is-starred');
      starIconSlot.innerHTML = ICONS.starOutline;
      starLabelSlot.textContent = 'Bookmark Gallery';
      starHintSlot.textContent = 'Save for later';
      starChipBtn.title = 'Bookmark this gallery (auto-removes when downloaded)';
    }
  }

  starChipBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!activeGallery) return;
    toggleBookmarkInLedger({
      site: 'eh',
      id: activeGallery.gid,
      url: activeGallery.url,
      title: activeGallery.title,
      titleJp: activeGallery.titleJp || null,
      author: activeGallery.author,
    });
    updatePopupStarState();
  });

  function showStatusError(message) {
    statusTextEl.textContent = message;
    statusEl.classList.add('eh-status-visible');
  }

  function clearStatusError() {
    statusTextEl.textContent = '';
    statusEl.classList.remove('eh-status-visible');
  }

  statusCloseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    clearStatusError();
  });

  function applyMinimizedState() {
    popup.classList.toggle('eh-minimized', isMinimized);
    minimizeBtn.textContent = isMinimized ? '+' : '−';
    minimizeBtn.title = isMinimized ? 'Expand Archiver Panel' : 'Minimize Archiver Panel';
  }

  if (isMinimized) {
    applyMinimizedState();
  }

  function setPopupCover(coverUrl) {
    if (coverUrl) {
      coverImgEl.src = coverUrl;
      coverImgEl.style.display = 'block';
      coverPlaceholderEl.style.display = 'none';
      ambientBgEl.style.backgroundImage = `url("${coverUrl.replace(/"/g, '\\"')}")`;
      ambientBgEl.style.opacity = '0.45';
    } else {
      coverImgEl.removeAttribute('src');
      coverImgEl.style.display = 'none';
      coverPlaceholderEl.style.display = 'flex';
      ambientBgEl.style.backgroundImage = 'none';
      ambientBgEl.style.opacity = '0';
    }
  }

  coverImgEl.addEventListener('error', () => {
    coverImgEl.style.display = 'none';
    coverPlaceholderEl.style.display = 'flex';
    ambientBgEl.style.backgroundImage = 'none';
    ambientBgEl.style.opacity = '0';
  });

  minimizeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    isMinimized = !isMinimized;
    if (isGalleryDetailPage) {
      try {
        localStorage.setItem(MINIMIZE_STORAGE_KEY, isMinimized ? '1' : '0');
      } catch {
        // Ignore
      }
    }
    applyMinimizedState();
  });

  function updateMetaAndSearchLinks(gallery) {
    const langText = gallery.language || 'Japanese';
    const typeText = gallery.langType || '';
    langNameEl.textContent = langText;

    if (typeText) {
      langTypeEl.textContent = typeText;
      langTypeEl.style.display = 'inline-block';
      langChipEl.title = `Language: ${langText} (${typeText})`;
    } else {
      langTypeEl.textContent = '';
      langTypeEl.style.display = 'none';
      langChipEl.title = `Language: ${langText}`;
    }

    const urls = buildSearchUrls(gallery.title, gallery.author);

    linkTitleEh.href = urls.title.ehentai;
    linkTitleEh.title = `Search title "${gallery.title}" on E-Hentai`;

    linkTitleExh.href = urls.title.exhentai;
    linkTitleExh.title = `Search title "${gallery.title}" on ExHentai`;

    linkTitleKoakuma.href = urls.title.koakuma;
    linkTitleKoakuma.title = `Search title "${gallery.title}" on koakuma.moe`;

    linkTitleChaika.href = urls.title.chaika;
    linkTitleChaika.title = `Search title "${gallery.title || gallery.author}" on panda.chaika.moe`;

    if (gallery.author && urls.author) {
      authorNameEl.textContent = gallery.author;
      authorChipEl.title = `Author / Circle: ${gallery.author}`;
      authorChipEl.style.display = 'inline-flex';

      authorSearchLabelText.textContent = gallery.author;
      authorSearchLabel.title = `Search by Author: ${gallery.author}`;

      linkAuthorEh.href = urls.author.ehentai;
      linkAuthorEh.title = `Search author "${gallery.author}" on E-Hentai`;

      linkAuthorExh.href = urls.author.exhentai;
      linkAuthorExh.title = `Search author "${gallery.author}" on ExHentai`;

      linkAuthorKoakuma.href = urls.author.koakuma;
      linkAuthorKoakuma.title = `Search author "${gallery.author}" on koakuma.moe`;

      linkAuthorChaika.href = urls.author.chaika;
      linkAuthorChaika.title = `Search author "${gallery.author}" on panda.chaika.moe`;

      authorSearchRow.style.display = 'flex';
    } else {
      authorChipEl.style.display = 'none';
      authorSearchRow.style.display = 'none';
    }

    updatePopupStarState();
  }

  function renderBuyKgpButton(overrideText = null) {
    const labelEl = btnBuyKgp.querySelector('.eh-popup-buy-label');
    const costEl = btnBuyKgp.querySelector('.eh-popup-buy-cost');
    labelEl.textContent = `+${BUY_AMOUNT_KGP} kGP`;

    if (overrideText !== null) {
      costEl.textContent = overrideText;
      return;
    }

    if (exchangeState.lowestAskPrice === null) {
      costEl.textContent = exchangeState.gpText === 'Not logged in' ? 'Login' : '...';
      btnBuyKgp.disabled = true;
      btnBuyKgp.classList.remove('eh-insufficient');
      btnBuyKgp.title = 'Waiting for kGP market price';
    } else {
      const totalCreditsCost = BUY_AMOUNT_KGP * exchangeState.lowestAskPrice;
      costEl.textContent = `${totalCreditsCost.toLocaleString()} C`;
      btnBuyKgp.disabled = false;

      if (
        exchangeState.creditsValue !== null &&
        totalCreditsCost > exchangeState.creditsValue
      ) {
        btnBuyKgp.classList.add('eh-insufficient');
        btnBuyKgp.title = `Insufficient Credits (Need ${totalCreditsCost.toLocaleString()} C, have ${exchangeState.creditsValue.toLocaleString()} C)`;
      } else {
        btnBuyKgp.classList.remove('eh-insufficient');
        btnBuyKgp.title = `Buy ${BUY_AMOUNT_KGP} kGP at ${exchangeState.lowestAskPrice.toLocaleString()} Credits/kGP (Total: ${totalCreditsCost.toLocaleString()} Credits)`;
      }
    }
  }

  function setButtonStatusOverride(btn, statusText, isWorking = false) {
    btn.classList.toggle('eh-working', isWorking);
    const rightEl = btn.querySelector('.eh-popup-btn-right');
    if (rightEl) {
      rightEl.innerHTML = `<span class="eh-popup-btn-status-text">${statusText}</span>`;
    }
  }

  function renderArchiveButton(btn, label, subBadge, iconSvg, option, ledgerFormatKey) {
    btn.classList.remove('eh-working');
    btn.innerHTML = '';

    const existing = activeGallery ? ledgerMap.get(`eh:${activeGallery.gid}`) : null;
    const isAlreadyDone = Boolean(existing && existing.dl && existing.dl[ledgerFormatKey]);
    const doneTagHtml = isAlreadyDone ? `<span class="eh-popup-btn-done-tag">✓</span>` : '';

    const left = document.createElement('span');
    left.className = 'eh-popup-btn-left';
    left.innerHTML = `
      <span class="eh-popup-btn-icon">${iconSvg}</span>
      <span class="eh-popup-btn-label">${label}</span>
      <span class="eh-popup-btn-sub">${subBadge}</span>
      ${doneTagHtml}
    `;

    const right = document.createElement('span');
    right.className = 'eh-popup-btn-right';

    if (!option) {
      right.innerHTML = `<span class="eh-popup-skeleton"></span>`;
      btn.disabled = true;
      btn.classList.remove('eh-insufficient');
    } else if (!option.available) {
      right.innerHTML = `<span class="eh-popup-btn-status-text">Unavailable</span>`;
      btn.disabled = true;
      btn.classList.remove('eh-insufficient');
    } else {
      const isFree = option.costValue === 0 || /free/i.test(option.costText);
      const isInsufficient =
        !isFree &&
        exchangeState.gpValue !== null &&
        option.costValue > exchangeState.gpValue;

      const pillClass = isFree
        ? 'eh-pill-free'
        : isInsufficient
          ? 'eh-pill-danger'
          : 'eh-pill-cost';

      const sizeHtml = option.sizeText
        ? `<span class="eh-popup-size-text">${option.sizeText}</span>`
        : '';

      right.innerHTML = `
        <span class="eh-popup-pill ${pillClass}">${option.costText}</span>
        ${sizeHtml}
      `;

      btn.disabled = false;
      if (isInsufficient) {
        btn.classList.add('eh-insufficient');
        btn.title = `Insufficient GP (Need ${option.costText}, have ${exchangeState.gpText})`;
      } else {
        btn.classList.remove('eh-insufficient');
        btn.title = `Download ${label} (${[option.costText, option.sizeText].filter(Boolean).join(' · ')})`;
      }
    }

    btn.appendChild(left);
    btn.appendChild(right);
  }

  function renderTorrentButton(torrentOption) {
    btnTorrent.classList.remove('eh-working');
    btnTorrent.innerHTML = '';

    const existing = activeGallery ? ledgerMap.get(`eh:${activeGallery.gid}`) : null;
    const isAlreadyDone = Boolean(existing && existing.dl && existing.dl.torrent);
    const doneTagHtml = isAlreadyDone ? `<span class="eh-popup-btn-done-tag">✓</span>` : '';

    const left = document.createElement('span');
    left.className = 'eh-popup-btn-left';
    const subTag =
      torrentOption && torrentOption.available && torrentOption.typeLabel
        ? `<span class="eh-popup-btn-sub">${torrentOption.typeLabel.replace(/\s*Torrent$/i, '')}</span>`
        : '';
    left.innerHTML = `
      <span class="eh-popup-btn-icon">${ICONS.torrent}</span>
      <span class="eh-popup-btn-label">Torrent</span>
      ${subTag}
      ${doneTagHtml}
    `;

    const right = document.createElement('span');
    right.className = 'eh-popup-btn-right';

    if (!torrentOption) {
      right.innerHTML = `<span class="eh-popup-skeleton"></span>`;
      btnTorrent.disabled = true;
    } else if (!torrentOption.available || !torrentOption.url) {
      right.innerHTML = `<span class="eh-popup-btn-status-text">Unavailable</span>`;
      btnTorrent.disabled = true;
      btnTorrent.title = 'No redistributable torrent available';
    } else {
      const seedsHtml =
        torrentOption.seeds !== null
          ? `<span class="eh-popup-pill eh-pill-seeds"><span class="eh-seed-dot"></span>${torrentOption.seeds} Seeds</span>`
          : '';
      const sizeHtml = torrentOption.sizeText
        ? `<span class="eh-popup-size-text">${torrentOption.sizeText}</span>`
        : '';

      right.innerHTML =
        seedsHtml || sizeHtml
          ? `${seedsHtml}${sizeHtml}`
          : `<span class="eh-popup-btn-status-text">${torrentOption.typeLabel}</span>`;

      btnTorrent.disabled = false;
      btnTorrent.title = `Download ${torrentOption.typeLabel}${torrentOption.name ? `: ${torrentOption.name}` : ''}`;
    }

    btnTorrent.appendChild(left);
    btnTorrent.appendChild(right);
  }

  function updateExchangeDisplay() {
    gpTextEl.textContent = exchangeState.gpText;
    miniGpEl.textContent = exchangeState.gpShortText;
    creditsTextEl.textContent = `Credits: ${exchangeState.creditsText}`;

    if (exchangeState.lowestAskPrice !== null) {
      const volNote =
        exchangeState.lowestAskVolume !== null
          ? ` · ${exchangeState.lowestAskVolume.toLocaleString()} kGP`
          : '';
      marketPriceEl.innerHTML = `Ask: <strong>${exchangeState.lowestAskPrice.toLocaleString()} C/kGP</strong>${volNote}`;
    } else {
      marketPriceEl.innerHTML = `Ask: <strong>N/A</strong>`;
    }

    renderBuyKgpButton();

    if (activeInfo) {
      renderArchiveButton(btnOrg, 'Original', 'ZIP', ICONS.archive, activeInfo.org, 'org');
      renderArchiveButton(btn1280, '1280x', 'Resample', ICONS.resample, activeInfo.res, '1280x');
    }
  }

  function extractLowestAsk(doc) {
    let lowestPrice = null;
    let lowestVol = null;

    const considerOrder = (volStr, priceStr) => {
      const vol = parseInt(volStr.replace(/,/g, ''), 10);
      const price = parseInt(priceStr.replace(/,/g, ''), 10);
      if (!Number.isNaN(price) && (lowestPrice === null || price < lowestPrice)) {
        lowestPrice = price;
        lowestVol = vol;
      }
    };

    const headerCells = Array.from(doc.querySelectorAll('th, td'));
    const askHeader = headerCells.find((cell) =>
      /Ask\s*\(Sellers\)/i.test((cell.textContent || '').trim())
    );

    if (askHeader) {
      const headerRow = askHeader.closest('tr');
      const table = askHeader.closest('table');

      if (table && headerRow) {
        let askStartCol = 0;
        for (const cell of Array.from(headerRow.cells)) {
          if (cell === askHeader) break;
          askStartCol += cell.colSpan || 1;
        }
        const askEndCol = askStartCol + (askHeader.colSpan || 1);

        const rows = Array.from(table.querySelectorAll('tr'));
        const startIdx = rows.indexOf(headerRow) + 1;

        for (let i = startIdx; i < rows.length; i++) {
          let colCursor = 0;
          const askParts = [];
          for (const cell of Array.from(rows[i].cells)) {
            const span = cell.colSpan || 1;
            if (colCursor >= askStartCol && colCursor < askEndCol) {
              askParts.push((cell.textContent || '').trim());
            }
            colCursor += span;
          }

          const joined = askParts.join(' ');
          const m = joined.match(/([\d,]+)\s*kGP\s*@\s*([\d,]+)\s*Credits/i);
          if (m) {
            considerOrder(m[1], m[2]);
          }
        }
      }
    }

    if (lowestPrice === null) {
      const askHeading = Array.from(doc.querySelectorAll('div, h2, h3, h4, b, strong, span')).find(
        (el) => /^\s*Ask\s*\(Sellers\)\s*$/i.test(el.textContent || '')
      );
      const container = askHeading?.parentElement;
      if (container) {
        const text = container.textContent || '';
        const regex = /([\d,]+)\s*kGP\s*@\s*([\d,]+)\s*Credits/gi;
        let match;
        while ((match = regex.exec(text)) !== null) {
          considerOrder(match[1], match[2]);
        }
      }
    }

    if (lowestPrice === null) {
      for (const row of Array.from(doc.querySelectorAll('tr'))) {
        const rowText = Array.from(row.cells)
          .map((c) => (c.textContent || '').trim())
          .join(' ');
        const matches = Array.from(
          rowText.matchAll(/([\d,]+)\s*kGP\s*@\s*([\d,]+)\s*Credits/gi)
        );
        if (matches.length >= 2) {
          considerOrder(matches[1][1], matches[1][2]);
        }
      }
    }

    return { lowestPrice, lowestVol };
  }

  function parseExchangeHtml(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const bodyText = doc.body ? doc.body.textContent : html;

    const gpMatch = bodyText.match(/Available:\s*([\d,.]+)\s*(k?GP)\b/i);
    if (gpMatch) {
      const rawNum = parseFloat(gpMatch[1].replace(/,/g, ''));
      const isKilo = /^k/i.test(gpMatch[2]);
      const exactGP = Math.round(rawNum * (isKilo ? 1000 : 1));

      exchangeState.gpValue = exactGP;
      exchangeState.gpShortText = `${exactGP.toLocaleString()} GP`;
      exchangeState.gpText = isKilo
        ? `${exactGP.toLocaleString()} GP (${gpMatch[1]} kGP)`
        : `${exactGP.toLocaleString()} GP`;
      exchangeState.fetchedAt = Date.now();
    } else if (/log on|login/i.test(bodyText)) {
      exchangeState.gpText = 'Not logged in';
      exchangeState.gpShortText = 'Login';
      exchangeState.gpValue = null;
    } else {
      exchangeState.gpText = 'Unavailable';
      exchangeState.gpShortText = 'N/A';
      exchangeState.gpValue = null;
    }

    const creditsMatch = bodyText.match(/Available:\s*([\d,]+)\s*Credits\b/i);
    if (creditsMatch) {
      const creditsVal = parseInt(creditsMatch[1].replace(/,/g, ''), 10);
      exchangeState.creditsValue = creditsVal;
      exchangeState.creditsText = `${creditsVal.toLocaleString()} C`;
    } else {
      exchangeState.creditsValue = null;
      exchangeState.creditsText = 'N/A';
    }

    const { lowestPrice, lowestVol } = extractLowestAsk(doc);
    exchangeState.lowestAskPrice = lowestPrice;
    exchangeState.lowestAskVolume = lowestVol;

    const forms = Array.from(doc.querySelectorAll('form'));
    const buyFormEl = forms.find((f) => {
      const submit = f.querySelector('input[type="submit"], button[type="submit"]');
      const submitLabel = submit ? submit.value || submit.textContent || '' : '';
      return /Buy\s*GP/i.test(submitLabel) || /Bid\s*Price\s*per\s*kGP/i.test(f.textContent || '');
    });

    if (buyFormEl) {
      const textInputs = Array.from(
        buyFormEl.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')
      );
      const hiddenInputs = Array.from(buyFormEl.querySelectorAll('input[type="hidden"]'));
      const submitInput = buyFormEl.querySelector('input[type="submit"], button[type="submit"]');

      const extraFields = {};
      hiddenInputs.forEach((inp) => {
        if (inp.name) extraFields[inp.name] = inp.value;
      });
      if (submitInput && submitInput.name) {
        extraFields[submitInput.name] = submitInput.value || 'Buy GP!';
      }

      exchangeState.buyForm = {
        action: buyFormEl.getAttribute('action') || GP_EXCHANGE_URL,
        countField: textInputs[0]?.name || 'count',
        priceField: textInputs[1]?.name || 'price',
        extraFields,
      };
    }

    const infoBox = doc.querySelector('#d, .stuffbox p[style*="color"], p[style*="red"]');
    return infoBox ? infoBox.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  async function fetchExchangeData(force = false) {
    const now = Date.now();
    if (!force && exchangeState.gpValue !== null && now - exchangeState.fetchedAt < GP_CACHE_TTL_MS) {
      updateExchangeDisplay();
      return exchangeState;
    }
    if (exchangeState.promise) {
      return exchangeState.promise;
    }

    gpRefreshEl.classList.add('eh-spinning');

    exchangeState.promise = (async () => {
      try {
        const { text: html } = await gmRequest({ method: 'GET', url: GP_EXCHANGE_URL });
        parseExchangeHtml(html);
      } catch {
        exchangeState.gpText = 'Error';
        exchangeState.gpShortText = 'Err';
        exchangeState.gpValue = null;
      } finally {
        exchangeState.promise = null;
        gpRefreshEl.classList.remove('eh-spinning');
        updateExchangeDisplay();
      }
      return exchangeState;
    })();

    return exchangeState.promise;
  }

  async function buy10kGPAtLowestPrice() {
    if (exchangeState.lowestAskPrice === null || !exchangeState.buyForm) {
      await fetchExchangeData(true);
    }
    if (exchangeState.lowestAskPrice === null) {
      throw new Error('Could not determine lowest kGP ask price.');
    }

    const price = exchangeState.lowestAskPrice;
    const totalCost = BUY_AMOUNT_KGP * price;
    if (exchangeState.creditsValue !== null && totalCost > exchangeState.creditsValue) {
      throw new Error(
        `Not enough Credits (Need ${totalCost.toLocaleString()} C, have ${exchangeState.creditsValue.toLocaleString()} C).`
      );
    }

    const form = exchangeState.buyForm || {
      action: GP_EXCHANGE_URL,
      countField: 'count',
      priceField: 'price',
      extraFields: { buy: 'Buy GP!' },
    };

    const params = new URLSearchParams();
    Object.entries(form.extraFields).forEach(([k, v]) => {
      params.append(k, v);
    });
    params.set(form.countField, String(BUY_AMOUNT_KGP));
    params.set(form.priceField, String(price));

    const postUrl = new URL(form.action, GP_EXCHANGE_URL).href;
    const prevGP = exchangeState.gpValue;

    const { text: responseHtml } = await gmRequest({
      method: 'POST',
      url: postUrl,
      data: params.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    const serverMsg = parseExchangeHtml(responseHtml);
    updateExchangeDisplay();

    if (
      prevGP !== null &&
      exchangeState.gpValue !== null &&
      exchangeState.gpValue <= prevGP &&
      serverMsg
    ) {
      throw new Error(serverMsg);
    }
  }

  function extractUrlFromOnclick(el, baseUrl) {
    if (!el) return '';
    const onclick = el.getAttribute('onclick') || '';
    const m = onclick.match(/['"]((?:https?:\/\/|\/|\?)[^'"]+)['"]/i);
    if (!m) return '';
    try {
      return new URL(m[1], baseUrl).href;
    } catch {
      return '';
    }
  }

  function extractAnchorUrl(anchor, baseUrl, preferOnclick = false) {
    if (!anchor) return '';
    const onclickUrl = extractUrlFromOnclick(anchor, baseUrl);
    if (preferOnclick && onclickUrl) {
      return onclickUrl;
    }

    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (rawHref && rawHref !== '#' && !/^javascript:/i.test(rawHref)) {
      try {
        return new URL(rawHref, baseUrl).href;
      } catch {
        // Fall through
      }
    }

    return onclickUrl;
  }

  function toUnpersonalizedTorrentUrl(rawUrl) {
    if (!rawUrl) return '';
    try {
      const u = new URL(rawUrl);
      if (/ehtracker\.org$/i.test(u.hostname) && u.searchParams.has('p')) {
        u.searchParams.delete('p');
      }
      return u.toString();
    } catch {
      return rawUrl;
    }
  }

  function extractTorrentLinksFromDetailDoc(doc, baseUrl) {
    let redistributableUrl = '';
    let personalizedUrl = '';

    for (const a of Array.from(doc.querySelectorAll('a'))) {
      const text = (a.textContent || '').trim();
      if (/Redistributable\s+Torrent/i.test(text)) {
        redistributableUrl = extractAnchorUrl(a, baseUrl, false);
      } else if (/Personalized\s+Torrent/i.test(text)) {
        personalizedUrl = toUnpersonalizedTorrentUrl(extractAnchorUrl(a, baseUrl, false));
      }
    }

    return { redistributableUrl, personalizedUrl };
  }

  function extractDetailUrlFromBlock(block, baseUrl) {
    for (const el of Array.from(block.querySelectorAll('[onclick]'))) {
      const u = extractUrlFromOnclick(el, baseUrl);
      if (u && (/gallerytorrents\.php/i.test(u) || /torid=/i.test(u))) {
        return u;
      }
    }

    for (const a of Array.from(block.querySelectorAll('a'))) {
      const u = extractAnchorUrl(a, baseUrl, false);
      if (u && (/gallerytorrents\.php/i.test(u) || /torid=/i.test(u))) {
        return u;
      }
    }

    const formEl = block.closest('form') || block.querySelector('form');
    if (formEl) {
      const rawAction = (formEl.getAttribute('action') || '').trim();
      if (rawAction) {
        try {
          const actionUrl = new URL(rawAction, baseUrl);
          formEl.querySelectorAll('input[type="hidden"]').forEach((inp) => {
            if (inp.name) actionUrl.searchParams.set(inp.name, inp.value);
          });
          if (/gallerytorrents\.php/i.test(actionUrl.href) || actionUrl.searchParams.has('torid')) {
            return actionUrl.href;
          }
        } catch {
          // Ignore
        }
      }
    }

    return '';
  }

  async function fetchTorrentInfo(gid, token) {
    const cacheKey = `${gid}_${token}`;
    if (torrentCache.has(cacheKey)) {
      return torrentCache.get(cacheKey);
    }
    if (torrentInFlight.has(cacheKey)) {
      return torrentInFlight.get(cacheKey);
    }

    const promise = (async () => {
      try {
        const torrentsUrl = `${window.location.origin}/gallerytorrents.php?gid=${gid}&t=${token}`;
        const { text: html, finalUrl } = await gmRequest({ method: 'GET', url: torrentsUrl });
        const doc = new DOMParser().parseFromString(html, 'text/html');

        const directLinks = extractTorrentLinksFromDetailDoc(doc, finalUrl);
        if (directLinks.redistributableUrl || directLinks.personalizedUrl) {
          const bodyText = doc.body ? doc.body.textContent : '';
          const sizeMatch = bodyText.match(/Size:\s*([\d.]+\s*[KMGT]?i?B)/i);
          const seedsMatch = bodyText.match(/Seeds:\s*(\d+)/i);
          const chosenUrl = directLinks.redistributableUrl || directLinks.personalizedUrl;

          const directResult = {
            available: true,
            url: chosenUrl,
            typeLabel: 'Redistributable Torrent',
            sizeText: sizeMatch ? sizeMatch[1].trim() : '',
            seeds: seedsMatch ? parseInt(seedsMatch[1], 10) : null,
            name: '',
          };
          torrentCache.set(cacheKey, directResult);
          return directResult;
        }

        const candidateBlocks = Array.from(doc.querySelectorAll('form, div, table')).filter(
          (el) => {
            const t = el.textContent || '';
            return /Size:\s*[\d.]+\s*[KMGT]?i?B/i.test(t) && /Seeds:\s*\d+/i.test(t);
          }
        );

        const leafBlocks = candidateBlocks.filter(
          (el) => !candidateBlocks.some((other) => other !== el && el.contains(other))
        );

        const entries = [];
        for (const block of leafBlocks) {
          const blockText = block.textContent || '';
          const sizeMatch = blockText.match(/Size:\s*([\d.]+\s*[KMGT]?i?B)/i);
          const seedsMatch = blockText.match(/Seeds:\s*(\d+)/i);
          const detailUrl = extractDetailUrlFromBlock(block, finalUrl);

          const torrentAnchor = Array.from(block.querySelectorAll('a')).find((a) => {
            const h = a.getAttribute('href') || '';
            const oc = a.getAttribute('onclick') || '';
            return /\.torrent(?:['"?#]|$)/i.test(h) || /\.torrent(?:['"?#]|$)/i.test(oc);
          });
          const unpersonalizedDirectUrl = torrentAnchor
            ? toUnpersonalizedTorrentUrl(extractAnchorUrl(torrentAnchor, finalUrl, false))
            : '';

          if (!detailUrl && !unpersonalizedDirectUrl) continue;

          entries.push({
            detailUrl,
            unpersonalizedDirectUrl,
            sizeText: sizeMatch ? sizeMatch[1].trim() : '',
            seeds: seedsMatch ? parseInt(seedsMatch[1], 10) : 0,
            name: torrentAnchor ? (torrentAnchor.textContent || '').trim() : '',
          });
        }

        let result = {
          available: false,
          url: '',
          typeLabel: '',
          sizeText: '',
          seeds: null,
          name: '',
        };

        if (entries.length > 0) {
          entries.sort((a, b) => (b.seeds || 0) - (a.seeds || 0));

          for (const entry of entries) {
            if (entry.detailUrl) {
              try {
                const { text: detailHtml, finalUrl: detailFinalUrl } = await gmRequest({
                  method: 'GET',
                  url: entry.detailUrl,
                });
                const detailDoc = new DOMParser().parseFromString(detailHtml, 'text/html');
                const links = extractTorrentLinksFromDetailDoc(detailDoc, detailFinalUrl);
                const chosenUrl = links.redistributableUrl || links.personalizedUrl;

                if (chosenUrl) {
                  result = {
                    available: true,
                    url: chosenUrl,
                    typeLabel: 'Redistributable Torrent',
                    sizeText: entry.sizeText,
                    seeds: entry.seeds,
                    name: entry.name,
                  };
                  break;
                }
              } catch {
                // Fall back
              }
            }

            if (entry.unpersonalizedDirectUrl) {
              result = {
                available: true,
                url: entry.unpersonalizedDirectUrl,
                typeLabel: 'Redistributable Torrent',
                sizeText: entry.sizeText,
                seeds: entry.seeds,
                name: entry.name,
              };
              break;
            }
          }
        }

        torrentCache.set(cacheKey, result);
        return result;
      } finally {
        torrentInFlight.delete(cacheKey);
      }
    })();

    torrentInFlight.set(cacheKey, promise);
    return promise;
  }

  function parseArchiverOption(doc, dltype) {
    const input = doc.querySelector(`input[name="dltype"][value="${dltype}"]`);
    const form = input ? input.closest('form') : null;
    const container = form ? form.parentElement : null;
    const text = container ? container.textContent : '';

    let costText = 'N/A';
    let costValue = 0;
    const costMatch = text.match(/Download Cost:\s*(Free!|[\d,]+\s*GP)/i);
    if (costMatch) {
      costText = costMatch[1].trim();
      costValue = /free/i.test(costText) ? 0 : parseInt(costText.replace(/[^\d]/g, ''), 10) || 0;
    }

    let sizeText = '';
    const sizeMatch = text.match(/Estimated Size:\s*([\d.]+\s*[KMGT]?i?B)/i);
    if (sizeMatch) {
      sizeText = sizeMatch[1].trim();
    }

    const dlcheckInput = form ? form.querySelector('input[name="dlcheck"]') : null;
    const dlcheck = dlcheckInput
      ? dlcheckInput.value
      : dltype === 'org'
        ? 'Download Original Archive'
        : 'Download Resample Archive';

    return {
      available: Boolean(form),
      costText,
      costValue,
      sizeText,
      dltype,
      dlcheck,
    };
  }

  async function fetchArchiverInfo(gid, token) {
    const cacheKey = `${gid}_${token}`;
    if (archiverCache.has(cacheKey)) {
      return archiverCache.get(cacheKey);
    }
    if (archiverInFlight.has(cacheKey)) {
      return archiverInFlight.get(cacheKey);
    }

    const promise = (async () => {
      try {
        const archiverUrl = `${window.location.origin}/archiver.php?gid=${gid}&token=${token}`;
        const { text: html } = await gmRequest({ method: 'GET', url: archiverUrl });
        const doc = new DOMParser().parseFromString(html, 'text/html');

        const info = {
          org: parseArchiverOption(doc, 'org'),
          res: parseArchiverOption(doc, 'res'),
        };

        if (info.org.available || info.res.available) {
          archiverCache.set(cacheKey, info);
        }
        return info;
      } finally {
        archiverInFlight.delete(cacheKey);
      }
    })();

    archiverInFlight.set(cacheKey, promise);
    return promise;
  }

  function extractHathRedirectUrl(html, doc, archiverUrl) {
    const jsRedirect = html.match(
      /(?:document|window)\.location(?:\.href)?\s*=\s*["']([^"']+)["']|location\.replace\(\s*["']([^"']+)["']\s*\)/i
    );
    const metaRefresh = doc.querySelector('meta[http-equiv="refresh" i]');
    const metaContent = metaRefresh?.getAttribute('content') || '';
    const metaUrlMatch = metaContent.match(/url\s*=\s*["']?([^"'\s>]+)["']?/i);
    const anchor = doc.querySelector(
      '#continue a, a[href*="hath.network"], a[href*="/archive/"]'
    );

    const rawTarget =
      (jsRedirect && (jsRedirect[1] || jsRedirect[2])) ||
      (metaUrlMatch && metaUrlMatch[1]) ||
      (anchor && anchor.getAttribute('href')) ||
      '';

    if (!rawTarget) return '';
    try {
      return new URL(rawTarget, archiverUrl).href;
    } catch {
      return '';
    }
  }

  async function resolveReadyHathFile(hathPageUrl, refererUrl, onProgress) {
    const startTime = Date.now();
    let consecutiveTransientErrors = 0;

    while (Date.now() - startTime < HATH_MAX_WAIT_MS) {
      const elapsedSec = Math.floor((Date.now() - startTime) / 1000);
      if (onProgress && elapsedSec > 0) {
        onProgress(`Preparing (${elapsedSec}s)...`);
      }

      let res;
      try {
        res = await gmRequest({
          method: 'GET',
          url: hathPageUrl,
          headers: refererUrl ? { Referer: refererUrl } : {},
          timeout: 45000,
        });
        consecutiveTransientErrors = 0;
      } catch (err) {
        consecutiveTransientErrors++;
        if (consecutiveTransientErrors > 2) {
          throw err;
        }
        await sleep(HATH_POLL_INTERVAL_MS);
        continue;
      }

      const { text: html, finalUrl } = res;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const anchors = Array.from(doc.querySelectorAll('a'));

      const targetAnchor =
        anchors.find((a) => /click\s+here\s+to\s+start\s+downloading/i.test(a.textContent || '')) ||
        anchors.find((a) => {
          const href = (a.getAttribute('href') || '').trim();
          return /\.(zip|cbz)(\?|$)/i.test(href) || /[?&]start=1\b/i.test(href);
        });

      if (targetAnchor) {
        const rawHref = (targetAnchor.getAttribute('href') || '').trim();
        if (rawHref && rawHref !== '#' && !/^javascript:/i.test(rawHref)) {
          return new URL(rawHref, finalUrl).href;
        }
      }

      await sleep(HATH_POLL_INTERVAL_MS);
    }

    throw new Error('Timed out waiting for H@H archive preparation.');
  }

  async function triggerArchiveDownload(gallery, option, onProgress) {
    if (onProgress) onProgress('Requesting...');

    const archiverUrl = `${window.location.origin}/archiver.php?gid=${gallery.gid}&token=${gallery.token}`;
    const body = `dltype=${encodeURIComponent(option.dltype)}&dlcheck=${encodeURIComponent(option.dlcheck)}`;

    const { text: html } = await gmRequest({
      method: 'POST',
      url: archiverUrl,
      data: body,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: archiverUrl,
      },
    });

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const resolvedHathUrl = extractHathRedirectUrl(html, doc, archiverUrl);

    if (!resolvedHathUrl) {
      const dbEl = doc.querySelector('#db');
      const errMsg = dbEl
        ? dbEl.textContent.replace(/\s+/g, ' ').trim().slice(0, 140)
        : 'Failed to retrieve archive link.';
      throw new Error(errMsg);
    }

    if (onProgress) onProgress('Preparing...');
    const fileUrl = await resolveReadyHathFile(resolvedHathUrl, archiverUrl, onProgress);

    if (onProgress) onProgress('Sending to IDM...');
    triggerBrowserDownloadForIDM(fileUrl);

    recordDownloadInLedger({
      site: 'eh',
      id: gallery.gid,
      title: gallery.title,
      titleJp: gallery.titleJp || null,
      author: gallery.author,
      formatKey: option.dltype === 'org' ? 'org' : '1280x',
    });

    const cacheKey = `${gallery.gid}_${gallery.token}`;
    if (archiverCache.has(cacheKey)) {
      const cached = archiverCache.get(cacheKey);
      if (cached[option.dltype]) {
        cached[option.dltype].costText = 'Free!';
        cached[option.dltype].costValue = 0;
      }
    }

    fetchExchangeData(true);
  }

  function positionPopup(coverEl) {
    if (isGalleryDetailPage) {
      popup.classList.add('eh-visible', 'eh-gallery-docked');
      popup.style.top = '14px';
      popup.style.right = '14px';
      popup.style.left = 'auto';
      return;
    }

    popup.classList.remove('eh-gallery-docked');
    popup.classList.add('eh-visible');

    if (!coverEl) return;

    const rect = coverEl.getBoundingClientRect();
    const margin = 8;
    const popupWidth = popup.offsetWidth || 600;
    const popupHeight = popup.offsetHeight || 385;

    let left = rect.left + rect.width / 2 - popupWidth / 2;
    let top = rect.top + rect.height / 2 - popupHeight / 2;

    left = Math.max(margin, Math.min(left, window.innerWidth - popupWidth - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - popupHeight - margin));

    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;
    popup.style.right = 'auto';
  }

  function hidePopup() {
    if (isBusy || isGalleryDetailPage) return;
    popup.classList.remove('eh-visible');
    activeGallery = null;
    activeInfo = null;
    activeTorrent = null;
  }

  function scheduleHide() {
    if (isGalleryDetailPage) return;
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hidePopup, HIDE_DELAY_MS);
  }

  function setAllButtonsDisabled(disabled) {
    btnBuyKgp.disabled = disabled;
    btnOrg.disabled = disabled;
    btn1280.disabled = disabled;
    btnTorrent.disabled = disabled;
  }

  function restoreAllButtons() {
    renderBuyKgpButton();
    if (activeInfo) {
      renderArchiveButton(btnOrg, 'Original', 'ZIP', ICONS.archive, activeInfo.org, 'org');
      renderArchiveButton(btn1280, '1280x', 'Resample', ICONS.resample, activeInfo.res, '1280x');
    }
    renderTorrentButton(activeTorrent);
    updatePopupStarState();
  }

  async function openPopupForGallery(coverEl, gallery) {
    activeGallery = gallery;
    activeInfo = null;
    activeTorrent = null;

    if (gallery.title && gallery.titleJp) {
      passivelyEnrichJapaneseTitle(gallery.title, gallery.titleJp);
    }

    const liveCoverUrl = extractCoverUrl(coverEl) || gallery.coverUrl || '';
    if (liveCoverUrl) {
      gallery.coverUrl = liveCoverUrl;
    }

    const galleryUrl = gallery.url || `${window.location.origin}/g/${gallery.gid}/${gallery.token}/`;
    gallery.url = galleryUrl;

    setPopupCover(liveCoverUrl);
    coverLinkEl.href = galleryUrl;
    gidBadgeEl.textContent = `#${gallery.gid}`;

    titleEl.textContent = gallery.title || `Gallery #${gallery.gid}`;
    titleEl.href = galleryUrl;
    titleEl.title = `Open gallery: ${gallery.title || `Gallery #${gallery.gid}`}`;

    updateMetaAndSearchLinks(gallery);
    clearStatusError();

    btnBuyKgp.classList.remove('eh-success', 'eh-insufficient');
    btnOrg.classList.remove('eh-success', 'eh-insufficient', 'eh-working');
    btn1280.classList.remove('eh-success', 'eh-insufficient', 'eh-working');
    btnTorrent.classList.remove('eh-success', 'eh-working');

    renderArchiveButton(btnOrg, 'Original', 'ZIP', ICONS.archive, null, 'org');
    renderArchiveButton(btn1280, '1280x', 'Resample', ICONS.resample, null, '1280x');
    renderTorrentButton(null);
    updateExchangeDisplay();
    positionPopup(coverEl);

    fetchExchangeData(false);

    fetchArchiverInfo(gallery.gid, gallery.token)
      .then((info) => {
        if (!activeGallery || activeGallery.gid !== gallery.gid) return;
        activeInfo = info;
        renderArchiveButton(btnOrg, 'Original', 'ZIP', ICONS.archive, info.org, 'org');
        renderArchiveButton(btn1280, '1280x', 'Resample', ICONS.resample, info.res, '1280x');
        positionPopup(coverEl);
      })
      .catch((err) => {
        if (!activeGallery || activeGallery.gid !== gallery.gid) return;
        setButtonStatusOverride(btnOrg, 'Error', false);
        setButtonStatusOverride(btn1280, 'Error', false);
        showStatusError(err.message || 'Failed to load archive info');
      });

    fetchTorrentInfo(gallery.gid, gallery.token)
      .then((tInfo) => {
        if (!activeGallery || activeGallery.gid !== gallery.gid) return;
        activeTorrent = tInfo;
        renderTorrentButton(tInfo);
        positionPopup(coverEl);
      })
      .catch(() => {
        if (!activeGallery || activeGallery.gid !== gallery.gid) return;
        activeTorrent = { available: false };
        renderTorrentButton(activeTorrent);
      });
  }

  async function handleBuyKgpClick() {
    if (isBusy) return;

    isBusy = true;
    setAllButtonsDisabled(true);
    clearStatusError();
    renderBuyKgpButton('Buying...');

    try {
      await buy10kGPAtLowestPrice();
      btnBuyKgp.classList.add('eh-success');
      renderBuyKgpButton('+10k GP!');
      setTimeout(() => {
        btnBuyKgp.classList.remove('eh-success');
        isBusy = false;
        restoreAllButtons();
      }, 1600);
    } catch (err) {
      isBusy = false;
      showStatusError(err.message || 'Failed to buy 10 kGP');
      restoreAllButtons();
    }
  }

  async function handleDownloadClick(btn, optionKey) {
    if (isBusy || !activeGallery || !activeInfo || !activeInfo[optionKey]?.available) return;

    const targetGallery = { ...activeGallery };
    const option = activeInfo[optionKey];

    isBusy = true;
    setAllButtonsDisabled(true);
    clearStatusError();

    const updateStatus = (text) => {
      setButtonStatusOverride(btn, text, true);
    };

    try {
      await triggerArchiveDownload(targetGallery, option, updateStatus);
      btn.classList.remove('eh-working');
      btn.classList.add('eh-success');
      setButtonStatusOverride(btn, 'Started!', false);
      setTimeout(() => {
        btn.classList.remove('eh-success');
        isBusy = false;
        if (activeGallery && activeGallery.gid === targetGallery.gid) {
          restoreAllButtons();
        }
      }, 1600);
    } catch (err) {
      btn.classList.remove('eh-working');
      isBusy = false;
      showStatusError(err.message || 'Download failed');
      restoreAllButtons();
    }
  }

  function handleTorrentClick() {
    if (isBusy || !activeTorrent || !activeTorrent.available || !activeTorrent.url) return;

    const targetGallery = { ...activeGallery };
    isBusy = true;
    setAllButtonsDisabled(true);
    clearStatusError();

    setButtonStatusOverride(btnTorrent, 'Downloading...', true);
    triggerBrowserDownloadForIDM(activeTorrent.url);

    recordDownloadInLedger({
      site: 'eh',
      id: targetGallery.gid,
      title: targetGallery.title,
      titleJp: targetGallery.titleJp || null,
      author: targetGallery.author,
      formatKey: 'torrent',
    });

    btnTorrent.classList.remove('eh-working');
    btnTorrent.classList.add('eh-success');
    setButtonStatusOverride(btnTorrent, 'Started!', false);
    setTimeout(() => {
      btnTorrent.classList.remove('eh-success');
      isBusy = false;
      if (activeGallery && activeGallery.gid === targetGallery.gid) {
        restoreAllButtons();
      }
    }, 1500);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popup.classList.contains('eh-visible') && !isBusy) {
      if (!isGalleryDetailPage) {
        hidePopup();
      }
    }
  });

  popup.addEventListener('mouseenter', () => {
    clearTimeout(hideTimer);
  });

  popup.addEventListener('mouseleave', () => {
    scheduleHide();
  });

  gpRefreshEl.addEventListener('click', (e) => {
    e.stopPropagation();
    gpTextEl.textContent = 'Refreshing...';
    fetchExchangeData(true);
  });

  btnBuyKgp.addEventListener('click', (e) => {
    e.stopPropagation();
    handleBuyKgpClick();
  });

  btnOrg.addEventListener('click', (e) => {
    e.stopPropagation();
    handleDownloadClick(btnOrg, 'org');
  });

  btn1280.addEventListener('click', (e) => {
    e.stopPropagation();
    handleDownloadClick(btn1280, 'res');
  });

  btnTorrent.addEventListener('click', (e) => {
    e.stopPropagation();
    handleTorrentClick();
  });

  function extractCardTagAuthor(card) {
    const artistTag = card.querySelector('.gt[title^="artist:"], .gtl[title^="artist:"]');
    if (artistTag) {
      return artistTag.getAttribute('title').replace(/^artist:\s*/i, '').trim();
    }
    const groupTag = card.querySelector('.gt[title^="group:"], .gtl[title^="group:"]');
    if (groupTag) {
      return groupTag.getAttribute('title').replace(/^group:\s*/i, '').trim();
    }
    return '';
  }

  function extractGalleryInfo(coverEl) {
    const card = coverEl.closest('.gl1t, tr') || coverEl;
    const link =
      coverEl.querySelector('a[href*="/g/"]') ||
      card.querySelector('a[href*="/g/"]');
    if (!link) return null;

    const match = link.href.match(/\/g\/(\d+)\/([0-9a-f]+)\/?/i);
    if (!match) return null;

    const titleNode = card.querySelector('.glink') || link;
    const imgNode = coverEl.querySelector('img[alt], img[title]');
    const title = (
      titleNode?.textContent ||
      imgNode?.getAttribute('title') ||
      imgNode?.getAttribute('alt') ||
      ''
    ).trim();

    const tagAuthor = extractCardTagAuthor(card);
    const { language, langType } = extractCardTagLanguage(card, title);

    return {
      gid: match[1],
      token: match[2],
      url: `${window.location.origin}/g/${match[1]}/${match[2]}/`,
      title,
      titleJp: null,
      author: tagAuthor || parseAuthorFromTitle(title),
      language,
      langType,
      coverUrl: extractCoverUrl(coverEl),
    };
  }

  function applyEhCoverBadgeState(coverEl, dlBadgeEl, bmBadgeEl, gallery) {
    const match = findLedgerMatch({
      site: 'eh',
      id: gallery.gid,
      title: gallery.title,
      titleJp: gallery.titleJp || '',
    });

    if (match) {
      coverEl.classList.add('eh-dl-marked');
      dlBadgeEl.textContent = formatDownloadBadgeText(match.entry);
      dlBadgeEl.title = formatDownloadSummary(match.entry);
    } else {
      coverEl.classList.remove('eh-dl-marked');
      dlBadgeEl.textContent = '';
    }

    const bmMatch = findBookmarkMatch({
      site: 'eh',
      id: gallery.gid,
      title: gallery.title,
      titleJp: gallery.titleJp || '',
    });

    if (bmMatch) {
      coverEl.classList.add('eh-bm-marked');
      bmBadgeEl.textContent = '★';
      bmBadgeEl.title = 'Bookmarked';
    } else {
      coverEl.classList.remove('eh-bm-marked');
      bmBadgeEl.textContent = '';
    }
  }

  function bindCover(coverEl) {
    if (coverEl.dataset.ehPopupBound === '1') return;
    const gallery = extractGalleryInfo(coverEl);
    if (!gallery) return;

    coverEl.dataset.ehPopupBound = '1';
    coverEl.classList.add('eh-dl-cover-host');

    const { stackEl, dlBadgeEl, bmBadgeEl } = createCoverBadgeStack(
      'eh-dl-badge-stack',
      'eh-dl-cover-badge',
      'eh-bm-cover-badge'
    );
    coverEl.appendChild(stackEl);

    const refreshCover = () => applyEhCoverBadgeState(coverEl, dlBadgeEl, bmBadgeEl, gallery);
    refreshCover();
    boundEhCovers.add(refreshCover);

    coverEl.addEventListener('mouseenter', () => {
      clearTimeout(hideTimer);
      clearTimeout(showTimer);
      showTimer = setTimeout(() => {
        if (!isBusy) {
          openPopupForGallery(coverEl, gallery);
        }
      }, SHOW_DELAY_MS);
    });

    coverEl.addEventListener('mouseleave', () => {
      scheduleHide();
    });
  }

  function scanCovers(root = document) {
    root.querySelectorAll('.gl3t, .gl1e, .glthumb').forEach(bindCover);
  }

  function extractGalleryDetailAuthor(title) {
    const rows = Array.from(document.querySelectorAll('#taglist tr'));
    let groupTag = '';

    for (const row of rows) {
      const label = (row.querySelector('td.tc')?.textContent || '').trim().toLowerCase();
      if (label === 'artist:') {
        const firstTag = row.querySelector('td:not(.tc) a')?.textContent?.trim();
        if (firstTag) return firstTag;
      } else if (label === 'group:' && !groupTag) {
        const firstGroup = row.querySelector('td:not(.tc) a')?.textContent?.trim();
        if (firstGroup) groupTag = firstGroup;
      }
    }

    return groupTag || parseAuthorFromTitle(title);
  }

  subscribeLedgerChanges(() => {
    for (const fn of boundEhCovers) {
      fn();
    }
    if (activeGallery) {
      updatePopupStarState();
      if (activeInfo) {
        renderArchiveButton(btnOrg, 'Original', 'ZIP', ICONS.archive, activeInfo.org, 'org');
        renderArchiveButton(btn1280, '1280x', 'Resample', ICONS.resample, activeInfo.res, '1280x');
      }
      renderTorrentButton(activeTorrent);
    }
  });

  if (isGalleryDetailPage) {
    const coverContainer = document.querySelector('#gd1');
    const romajiTitle = (document.querySelector('#gn')?.textContent || '').trim();
    const jpTitle = (document.querySelector('#gj')?.textContent || '').trim();
    const titleText = (romajiTitle || jpTitle || document.title || '').trim();

    const { language, langType } = extractGalleryDetailLanguage(titleText);

    const pageGallery = {
      gid: galleryPageMatch[1],
      token: galleryPageMatch[2],
      url: `${window.location.origin}/g/${galleryPageMatch[1]}/${galleryPageMatch[2]}/`,
      title: titleText,
      titleJp: jpTitle || null,
      author: extractGalleryDetailAuthor(titleText),
      language,
      langType,
      coverUrl: extractCoverUrl(coverContainer),
    };

    if (coverContainer) {
      coverContainer.classList.add('eh-dl-cover-host');
      const { stackEl, dlBadgeEl, bmBadgeEl } = createCoverBadgeStack(
        'eh-dl-badge-stack',
        'eh-dl-cover-badge',
        'eh-bm-cover-badge'
      );
      coverContainer.appendChild(stackEl);

      const refreshDetailCover = () =>
        applyEhCoverBadgeState(coverContainer, dlBadgeEl, bmBadgeEl, pageGallery);
      refreshDetailCover();
      boundEhCovers.add(refreshDetailCover);
    }

    openPopupForGallery(coverContainer, pageGallery);
  } else {
    scanCovers();
    fetchExchangeData(false);

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.matches('.gl3t, .gl1e, .glthumb')) {
              bindCover(node);
            } else {
              scanCovers(node);
            }
          }
        }
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  setupAutoPullOnBrowserOpen();
})();
