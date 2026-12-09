/* Umut Sesli Kitap — Bulut HTTPS PWA + Çevrimdışı-Öncelikli Okuyucu (v2) */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const audioEl = $('audioEl');

  // ── Bağlantı Yönetimi (Yerel PC veya GitHub Pages HTTPS → Cloudflare Tünel) ──
  const isRemoteHost =
    location.hostname.endsWith('github.io') ||
    location.hostname.endsWith('pages.dev') ||
    (location.protocol === 'https:' && !location.hostname.includes('localhost') && !location.hostname.startsWith('192.168.'));

  const Conn = {
    serverUrl: (localStorage.getItem('sk_server_url') || '').replace(/\/+$/, ''),
    token: localStorage.getItem('sk_auth_token') || '',
    captureFromUrl() {
      const qs = new URLSearchParams(location.search);
      const srv = qs.get('server');
      const tok = qs.get('token');
      let changed = false;
      if (srv) {
        this.serverUrl = srv.trim().replace(/\/+$/, '');
        localStorage.setItem('sk_server_url', this.serverUrl);
        changed = true;
      }
      if (tok) {
        this.token = tok.trim();
        localStorage.setItem('sk_auth_token', this.token);
        changed = true;
      }
      if (changed) {
        try {
          history.replaceState({}, '', location.pathname);
        } catch {}
      }
      return changed;
    },
    apiBase() {
      return isRemoteHost ? this.serverUrl : '';
    },
    hasEndpoint() {
      return !isRemoteHost || Boolean(this.serverUrl);
    },
    apiUrl(path) {
      if (!path) return '';
      if (/^https?:\/\//i.test(path)) return path;
      const base = this.apiBase();
      return base ? `${base}${path}` : path;
    },
    mediaUrl(path) {
      if (!path) return '';
      if (path.startsWith('data:') || path.startsWith('blob:') || path.startsWith('./')) return path;
      const full = this.apiUrl(path);
      if (!isRemoteHost || !this.token) return full;
      const sep = full.includes('?') ? '&' : '?';
      return `${full}${sep}token=${encodeURIComponent(this.token)}`;
    },
    headers(extra = {}) {
      const h = { ...extra };
      if (isRemoteHost && this.token) h['X-Auth-Token'] = this.token;
      return h;
    },
  };

  // ── IndexedDB Çevrimdışı Depo ────────────────────────────────────────────
  const OfflineDB = {
    db: null,
    async open() {
      if (this.db) return this.db;
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('umut_sesli_kitap_offline', 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('chapters')) {
            db.createObjectStore('chapters', { keyPath: 'chapterId' });
          }
        };
        req.onsuccess = () => {
          this.db = req.result;
          resolve(this.db);
        };
        req.onerror = () => reject(req.error);
      });
    },
    async getAll() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('chapters', 'readonly');
        const req = tx.objectStore('chapters').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    },
    async get(chapterId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('chapters', 'readonly');
        const req = tx.objectStore('chapters').get(chapterId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    },
    async put(rec) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('chapters', 'readwrite');
        tx.objectStore('chapters').put(rec);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    },
    async remove(chapterId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('chapters', 'readwrite');
        tx.objectStore('chapters').delete(chapterId);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    },
  };

  // ── Yerel İlerleme & Yer İmi Yardımcıları (PC kapalıyken bile çalışır!) ──
  function getLocalProgress(bookId) {
    try {
      return JSON.parse(localStorage.getItem(`sk_prog_${bookId}`) || 'null');
    } catch {
      return null;
    }
  }

  function getLocalBookmarks(bookId) {
    try {
      return JSON.parse(localStorage.getItem(`sk_bm_${bookId}`) || '[]');
    } catch {
      return [];
    }
  }

  function saveLocalBookmark(bookId, bm) {
    const list = getLocalBookmarks(bookId);
    list.unshift({ ...bm, id: `local_${Date.now()}`, created_at: Date.now() / 1000 });
    try {
      localStorage.setItem(`sk_bm_${bookId}`, JSON.stringify(list.slice(0, 50)));
    } catch {}
  }

  // ── Uygulama Durumu ──────────────────────────────────────────────────────
  const SPEEDS = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];
  const SLEEP_MODES = [
    { id: 'off', label: 'Kapalı', mins: 0 },
    { id: '10', label: '10 dk', mins: 10 },
    { id: '15', label: '15 dk', mins: 15 },
    { id: '30', label: '30 dk', mins: 30 },
    { id: '45', label: '45 dk', mins: 45 },
    { id: '60', label: '60 dk', mins: 60 },
    { id: 'chapter', label: 'Bölüm Sonu', mins: -1 },
  ];
  const THEMES = ['dark', 'sepia', 'warm'];

  const state = {
    view: 'library',
    online: false,
    info: null,
    books: [],
    currentBook: null,
    currentChapter: null,
    offlineMap: new Map(),
    activeBlobUrl: null,
    engineStatus: null,
    player: {
      bookId: null,
      bookTitle: '',
      author: '',
      coverUrl: '',
      chapterId: null,
      chapterIdx: 0,
      chapterTitle: '',
      segments: [],
      mode: null, // 'merged' | 'offline' | 'segment'
      segIdx: 0,
      waitingSegIdx: null,
      speed: parseFloat(localStorage.getItem('sk_speed') || '1.0'),
      sleepIdx: 0,
      sleepEndTs: 0,
      lastProgressPush: 0,
      seeking: false,
    },
    reader: {
      fontSize: parseInt(localStorage.getItem('sk_font') || '18', 10),
      theme: localStorage.getItem('sk_theme') || 'dark',
      userScrolledAt: 0,
    },
  };

  // ── Yardımcılar ──────────────────────────────────────────────────────────
  let toastTimer = null;
  function showToast(msg, ms = 3000) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function api(path, opts = {}, timeoutMs = 4500) {
    if (!Conn.hasEndpoint()) {
      throw new Error('PC bağlantısı tanımlı değil (Çevrimdışı Mod).');
    }
    const url = Conn.apiUrl(path);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...opts,
        headers: Conn.headers(opts.headers || {}),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        let msg = `Hata (${res.status})`;
        try {
          const j = await res.json();
          if (j.detail) msg = j.detail;
        } catch {}
        throw new Error(msg);
      }
      const ct = res.headers.get('content-type') || '';
      return ct.includes('application/json') ? res.json() : res;
    } finally {
      clearTimeout(timer);
    }
  }

  function setOnlineState(isOnline) {
    state.online = isOnline;
    const banner = $('offlineBanner');
    const txt = $('offlineBannerText');
    const pill = $('connStatusPill');
    if (isOnline) {
      banner.classList.add('hidden');
      if (pill) {
        pill.textContent = 'PC Bağlı';
        pill.className = 'status-pill ready';
      }
    } else {
      const cnt = state.offlineMap.size;
      txt.textContent = cnt > 0
        ? `Çevrimdışı mod (PC kapalı) — Telefonda kayıtlı ${cnt} bölüm dinlemeye hazır.`
        : 'Çevrimdışı mod — Yeni kitap eklemek için PC açıkken Telegram linki veya QR ile bağlan.';
      banner.style.background = cnt > 0 ? 'rgba(96, 165, 250, 0.14)' : 'rgba(229, 169, 59, 0.14)';
      banner.style.color = cnt > 0 ? '#93c5fd' : 'var(--accent)';
      banner.style.borderBottomColor = 'var(--border)';
      banner.classList.remove('hidden');
      if (pill) {
        pill.textContent = 'Çevrimdışı (PC Kapalı)';
        pill.className = 'status-pill';
      }
    }
  }

  function applyTheme(theme) {
    state.reader.theme = THEMES.includes(theme) ? theme : 'dark';
    document.documentElement.setAttribute('data-theme', state.reader.theme);
    localStorage.setItem('sk_theme', state.reader.theme);
    const labelMap = { dark: 'Gece', sepia: 'Sepya', warm: 'Kahve' };
    $('btnThemeCycle').textContent = labelMap[state.reader.theme] || 'Tema';
  }

  function applyFontSize(sz) {
    const clamped = Math.max(14, Math.min(26, sz));
    state.reader.fontSize = clamped;
    document.documentElement.style.setProperty('--reader-font', `${clamped}px`);
    localStorage.setItem('sk_font', String(clamped));
  }

  function applyPlaybackSpeed(sp) {
    state.player.speed = sp;
    audioEl.playbackRate = sp;
    audioEl.preservesPitch = true;
    audioEl.webkitPreservesPitch = true;
    localStorage.setItem('sk_speed', String(sp));
    $('fpSpeedVal').textContent = `${sp.toFixed(2).replace(/\.00$/, '.0')}x`;
  }

  // ── Görünüm Değiştirme ───────────────────────────────────────────────────
  function setView(name) {
    state.view = name;
    ['Library', 'Book', 'Reader', 'Queue', 'Settings'].forEach((v) => {
      const el = $(`view${v}`);
      if (el) el.classList.toggle('hidden', v.toLowerCase() !== name);
    });

    document.querySelectorAll('.nav-item').forEach((btn) => {
      const target = btn.dataset.nav;
      const isAct = target === name || (name === 'book' && target === 'library');
      btn.classList.toggle('active', isAct);
    });

    const btnBack = $('btnBack');
    if (name === 'library') {
      btnBack.classList.add('hidden');
      $('topTitle').textContent = 'Kitaplığım';
      $('topSub').textContent = state.online
        ? `${state.info?.voice_engine || 'Yazgı Erkek 1'} · PC Bağlı`
        : 'Çevrimdışı Mod · Telefon Hafızası';
    } else if (name === 'book') {
      btnBack.classList.remove('hidden');
      $('topTitle').textContent = state.currentBook ? state.currentBook.title : 'Kitap';
      $('topSub').textContent = state.currentBook ? state.currentBook.author : '';
    } else if (name === 'reader') {
      btnBack.classList.remove('hidden');
      $('topTitle').textContent = state.currentBook ? state.currentBook.title : 'Okuyucu';
      $('topSub').textContent = state.currentChapter ? state.currentChapter.title : '';
    } else if (name === 'queue') {
      btnBack.classList.add('hidden');
      $('topTitle').textContent = 'Çevrimdışı & Üretim';
      $('topSub').textContent = state.online ? 'PC Motoru + Telefon Hafızası' : 'Telefon Hafızası';
      renderOfflineList();
    } else if (name === 'settings') {
      btnBack.classList.add('hidden');
      $('topTitle').textContent = 'Ayarlar';
      $('topSub').textContent = 'PC bağlantısı ve ses profili';
      loadSettingsUI();
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // ── Çevrimdışı Liste Yenileme ────────────────────────────────────────────
  async function refreshOfflineMap() {
    try {
      const all = await OfflineDB.getAll();
      state.offlineMap.clear();
      for (const rec of all) {
        state.offlineMap.set(rec.chapterId, rec);
      }
    } catch {}
  }

  async function renderOfflineList() {
    await refreshOfflineMap();
    const list = $('offlineList');
    const items = Array.from(state.offlineMap.values()).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    let totalBytes = 0;
    items.forEach((it) => { totalBytes += it.blob ? it.blob.size : 0; });
    $('offlineStorageInfo').textContent = `${(totalBytes / (1024 * 1024)).toFixed(1)} MB · ${items.length} bölüm`;

    if (!items.length) {
      list.innerHTML = `<div class="empty-state"><div class="empty-icon">📱</div><h3>Çevrimdışı kayıtlı bölüm yok</h3><p>PC açıkken hazır bir bölümün altındaki <strong>📱 Çevrimdışı Kaydet</strong> butonuna dokun; PC'yi kapatıp eve gittiğinde buradan internetsiz dinle.</p></div>`;
      return;
    }

    list.innerHTML = items.map((it) => {
      const mb = ((it.blob?.size || 0) / (1024 * 1024)).toFixed(1);
      return `
        <div class="chapter-card">
          <div class="chapter-top">
            <div class="chap-num">✓</div>
            <div class="chap-info">
              <div class="chap-title">${escHtml(it.bookTitle)} — ${escHtml(it.chapterTitle)}</div>
              <div class="chap-meta">
                <span>${fmtTime(it.durationSec)}</span>
                <span>${mb} MB</span>
                <span class="status-pill offline">Telefonda Hazır</span>
              </div>
            </div>
          </div>
          <div class="chap-actions">
            <button class="pill-btn primary sm" data-play-offline="${escHtml(it.chapterId)}">▶ Dinle</button>
            <button class="pill-btn ghost sm" data-read-offline="${escHtml(it.chapterId)}">📖 Metin</button>
            <button class="pill-btn danger sm" data-del-offline="${escHtml(it.chapterId)}">Sil</button>
          </div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('[data-play-offline]').forEach((btn) => {
      btn.addEventListener('click', () => playOfflineChapter(btn.dataset.playOffline));
    });
    list.querySelectorAll('[data-read-offline]').forEach((btn) => {
      btn.addEventListener('click', () => openReader(btn.dataset.readOffline));
    });
    list.querySelectorAll('[data-del-offline]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await OfflineDB.remove(btn.dataset.delOffline);
        showToast('Çevrimdışı kayıt silindi');
        renderOfflineList();
        if (state.view === 'book' && state.currentBook) renderBookDetail();
      });
    });
  }

  // ── Kitaplık Yükleme & Render ────────────────────────────────────────────
  function buildOfflineBooksList() {
    const map = new Map();
    for (const rec of state.offlineMap.values()) {
      if (!map.has(rec.bookId)) {
        const lp = getLocalProgress(rec.bookId);
        map.set(rec.bookId, {
          id: rec.bookId,
          title: rec.bookTitle,
          author: rec.author || '',
          cover_url: rec.coverDataUrl || './icons/icon-192.png',
          chapter_count: 0,
          ready_chapters: 0,
          total_segments: 0,
          ready_segments: 0,
          est_total_min: 0,
          last_chapter_idx: lp?.chapter_idx || 0,
          last_segment_idx: lp?.segment_idx || 0,
          last_time_sec: lp?.time_sec || 0,
          last_opened_at: rec.savedAt || 0,
          offlineOnly: true,
        });
      }
      const b = map.get(rec.bookId);
      b.chapter_count += 1;
      b.ready_chapters += 1;
      b.est_total_min += Math.max(1, Math.round((rec.durationSec || 60) / 60));
    }
    return Array.from(map.values()).sort((a, b) => (b.last_opened_at || 0) - (a.last_opened_at || 0));
  }

  async function loadLibrary() {
    await refreshOfflineMap();
    // Çevrimdışı kayıtları hemen göster (PC kapalıysa kullanıcı 0 ms bekler!)
    if (!state.books.length && state.offlineMap.size) {
      state.books = buildOfflineBooksList();
      renderLibrary();
    }

    try {
      const books = await api('/api/books', {}, 4500);
      // Yerel ilerlemeyi de dikkate al
      state.books = books.map((b) => ({
        ...b,
        cover_url: b.cover_url ? Conn.mediaUrl(b.cover_url) : './icons/icon-192.png',
      }));
      setOnlineState(true);
    } catch {
      state.books = buildOfflineBooksList();
      setOnlineState(false);
    }
    if (state.view === 'library') {
      $('topSub').textContent = state.online
        ? `${state.info?.voice_engine || 'Yazgı Erkek 1'} · PC Bağlı`
        : 'Çevrimdışı Mod · Telefon Hafızası';
    }
    renderLibrary();
  }

  function renderLibrary() {
    const grid = $('bookGrid');
    const empty = $('emptyLibrary');
    const cont = $('continueCard');
    $('bookCountBadge').textContent = `${state.books.length} kitap`;

    if (!state.books.length) {
      grid.innerHTML = '';
      cont.classList.add('hidden');
      empty.classList.remove('hidden');
      if (!state.online && isRemoteHost) {
        $('emptyTitle').textContent = 'Telefonda henüz kayıtlı kitap yok';
        $('emptyDesc').textContent = "Bilgisayarın açıkken Telegram'a gelen bağlantı linkine dokun (veya QR okut), kitaplarından '📱 Çevrimdışı Kaydet'e bas. Sonra PC kapalıyken bile buradan dinle!";
        $('btnEmptyAdd').textContent = 'Ayarlar · PC Bağla';
      } else {
        $('emptyTitle').textContent = 'Henüz kitap eklemedin';
        $('emptyDesc').textContent = 'EPUB, PDF, DOCX, TXT yükle veya doğrudan metin yapıştır. Stüdyo sesle dinle ve telefonuna çevrimdışı kaydet.';
        $('btnEmptyAdd').textContent = 'İlk Kitabını Ekle';
      }
      return;
    }
    empty.classList.add('hidden');

    const topBook = state.books[0];
    if (topBook) {
      const cover = topBook.cover_url || './icons/icon-192.png';
      const lp = getLocalProgress(topBook.id);
      const chIdx = lp ? lp.chapter_idx : (topBook.last_chapter_idx || 0);
      const tSec = lp ? lp.time_sec : (topBook.last_time_sec || 0);
      const pct = topBook.total_segments
        ? Math.round((topBook.ready_segments / Math.max(1, topBook.total_segments)) * 100)
        : (topBook.offlineOnly ? 100 : 0);
      cont.innerHTML = `
        <img src="${escHtml(cover)}" class="continue-cover" alt="" />
        <div class="continue-info">
          <div class="continue-label">Kaldığın Yerden Devam Et</div>
          <div class="continue-title">${escHtml(topBook.title)}</div>
          <div class="continue-meta">Bölüm ${chIdx + 1} · ${fmtTime(tSec)} · ~${topBook.est_total_min} dk</div>
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>
        <button class="play-circle sm" aria-label="Devam et">▶</button>
      `;
      cont.classList.remove('hidden');
      cont.onclick = () => openBook(topBook.id, true);
    }

    grid.innerHTML = state.books.map((b) => {
      const cover = b.cover_url || './icons/icon-192.png';
      const pct = b.total_segments
        ? Math.round((b.ready_segments / Math.max(1, b.total_segments)) * 100)
        : (b.offlineOnly ? 100 : 0);
      const hasAnyOff = Array.from(state.offlineMap.values()).some((r) => r.bookId === b.id);
      const badgeCls = hasAnyOff || pct === 100 ? 'cover-badge ready' : 'cover-badge';
      const badgeTxt = hasAnyOff ? '✓ Telefonda' : (pct === 100 ? '✓ Hazır' : `%${pct}`);
      return `
        <article class="book-card" data-book-id="${escHtml(b.id)}">
          <div class="book-cover-box">
            <img src="${escHtml(cover)}" alt="" loading="lazy" />
            <span class="${badgeCls}">${badgeTxt}</span>
          </div>
          <div class="book-card-body">
            <div class="book-card-title">${escHtml(b.title)}</div>
            <div class="book-card-author">${escHtml(b.author)}</div>
            <div class="book-card-stats">${b.chapter_count} bölüm · ~${b.est_total_min} dk</div>
            <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
          </div>
        </article>
      `;
    }).join('');

    grid.querySelectorAll('.book-card').forEach((card) => {
      card.addEventListener('click', () => openBook(card.dataset.bookId, false));
    });
  }

  // ── Kitap Detayı ─────────────────────────────────────────────────────────
  async function openBook(bookId, autoResume = false) {
    await refreshOfflineMap();
    try {
      const bd = await api(`/api/books/${bookId}`, {}, 5000);
      bd.cover_url = bd.cover_url ? Conn.mediaUrl(bd.cover_url) : './icons/icon-192.png';
      state.currentBook = bd;
      setOnlineState(true);
    } catch {
      const offlineChaps = Array.from(state.offlineMap.values())
        .filter((r) => r.bookId === bookId)
        .sort((a, b) => (a.chapterIdx || 0) - (b.chapterIdx || 0));
      if (!offlineChaps.length) {
        showToast('PC kapalı ve bu kitabın çevrimdışı kaydı yok.');
        return;
      }
      const lp = getLocalProgress(bookId);
      state.currentBook = {
        id: bookId,
        title: offlineChaps[0].bookTitle,
        author: offlineChaps[0].author || '',
        cover_url: offlineChaps[0].coverDataUrl || './icons/icon-192.png',
        est_total_min: Math.max(1, Math.round(offlineChaps.reduce((a, x) => a + (x.durationSec || 0), 0) / 60)),
        last_chapter_idx: lp?.chapter_idx || 0,
        last_segment_idx: lp?.segment_idx || 0,
        last_time_sec: lp?.time_sec || 0,
        bookmarks: getLocalBookmarks(bookId),
        chapters: offlineChaps.map((r) => ({
          id: r.chapterId,
          book_id: bookId,
          idx: r.chapterIdx || 0,
          title: r.chapterTitle,
          status: 'ready',
          has_merged: true,
          duration_sec: r.durationSec || 0,
          est_min: Math.max(1, Math.round((r.durationSec || 60) / 60)),
          total_segments: (r.segments || []).length,
          ready_segments: (r.segments || []).length,
          progress: 1,
        })),
      };
      setOnlineState(false);
    }

    renderBookDetail();
    setView('book');

    if (autoResume && state.currentBook.chapters.length) {
      const lp = getLocalProgress(state.currentBook.id);
      const targetIdx = Math.min(lp ? lp.chapter_idx : (state.currentBook.last_chapter_idx || 0), state.currentBook.chapters.length - 1);
      const ch = state.currentBook.chapters[targetIdx] || state.currentBook.chapters[0];
      const segIdx = lp ? lp.segment_idx : (state.currentBook.last_segment_idx || 0);
      const tSec = lp ? lp.time_sec : (state.currentBook.last_time_sec || 0);
      await startListeningChapter(ch.id, segIdx, tSec);
    }
  }

  function renderBookDetail() {
    const b = state.currentBook;
    if (!b) return;
    const cover = b.cover_url || './icons/icon-192.png';
    const readyChaps = b.chapters.filter((c) => c.has_merged);
    const unsavedReady = readyChaps.filter((c) => !state.offlineMap.has(c.id));

    $('bookHero').innerHTML = `
      <img src="${escHtml(cover)}" class="book-hero-cover" alt="" />
      <div class="book-hero-info">
        <h2>${escHtml(b.title)}</h2>
        <div class="book-hero-meta">${escHtml(b.author)}<br/>${b.chapters.length} bölüm · ${readyChaps.length} hazır · ~${b.est_total_min} dk</div>
        <button id="btnResumeBook" class="pill-btn primary">▶ Kaldığın Yerden Dinle</button>
      </div>
    `;

    $('btnResumeBook').onclick = () => {
      const lp = getLocalProgress(b.id);
      const idx = Math.min(lp ? lp.chapter_idx : (b.last_chapter_idx || 0), b.chapters.length - 1);
      const ch = b.chapters[idx] || b.chapters[0];
      if (ch) {
        startListeningChapter(
          ch.id,
          lp ? lp.segment_idx : (b.last_segment_idx || 0),
          lp ? lp.time_sec : (b.last_time_sec || 0)
        );
      }
    };

    const actions = $('bookActionsBar');
    actions.innerHTML = `
      ${state.online && unsavedReady.length > 0 ? `<button id="btnSaveAllOffline" class="pill-btn primary sm">📱 Tüm Hazır Bölümleri Telefona Kaydet (${unsavedReady.length})</button>` : ''}
      ${state.online ? `<button id="btnGenAllBook" class="pill-btn secondary sm">🎙️ Tüm Kitabı Hazırla</button>` : ''}
      ${state.online && readyChaps.length > 0 ? `<a class="pill-btn secondary sm" style="text-decoration:none" href="${escHtml(Conn.mediaUrl(`/api/books/${b.id}/download/m4b`))}">📦 M4B İndir</a>` : ''}
      ${state.online ? `<button id="btnDelBook" class="pill-btn danger sm">Kitabı Sil</button>` : ''}
    `;

    const saveAllBtn = $('btnSaveAllOffline');
    if (saveAllBtn) {
      saveAllBtn.onclick = async () => {
        saveAllBtn.disabled = true;
        let done = 0;
        for (const ch of unsavedReady) {
          saveAllBtn.textContent = `Kaydediliyor (${done + 1}/${unsavedReady.length})...`;
          try {
            await saveChapterOffline(ch.id, null, true);
            done += 1;
          } catch {}
        }
        showToast(`${done} bölüm telefonuna çevrimdışı kaydedildi! PC kapalıyken de çalar.`);
        renderBookDetail();
      };
    }

    const genBtn = $('btnGenAllBook');
    if (genBtn) {
      genBtn.onclick = async () => {
        try {
          const res = await api(`/api/books/${b.id}/generate`, { method: 'POST' }, 15000);
          showToast(res.queued_segments ? `${res.queued_segments} paragraf kuyruğa eklendi!` : 'Tüm bölümler zaten hazır!');
          refreshCurrentBookSoft();
        } catch (e) { showToast(e.message); }
      };
    }

    const delBtn = $('btnDelBook');
    if (delBtn) {
      delBtn.onclick = async () => {
        if (!confirm(`"${b.title}" kitabını ve tüm ses dosyalarını silmek istiyor musun?`)) return;
        try {
          await api(`/api/books/${b.id}`, { method: 'DELETE' }, 15000);
          showToast('Kitap silindi');
          state.currentBook = null;
          await loadLibrary();
          setView('library');
        } catch (e) { showToast(e.message); }
      };
    }

    // Bölümler listesi
    const chList = $('chapterList');
    chList.innerHTML = b.chapters.map((c) => {
      const isOff = state.offlineMap.has(c.id);
      const pct = Math.round((c.progress || 0) * 100);
      let stBadge = `<span class="status-pill">Hazır değil</span>`;
      if (c.has_merged) stBadge = `<span class="status-pill ready">✓ Hazır · ${fmtTime(c.duration_sec)}</span>`;
      else if (c.status === 'generating' || pct > 0) stBadge = `<span class="status-pill generating">Üretiliyor %${pct} (${c.ready_segments}/${c.total_segments})</span>`;
      else if (c.status === 'error') stBadge = `<span class="status-pill" style="color:var(--red)">Hata</span>`;

      const offBadge = isOff ? `<span class="status-pill offline">✓ Telefonda</span>` : '';
      const mp3Href = Conn.mediaUrl(`/api/chapters/${c.id}/audio?download=1`);

      return `
        <div class="chapter-card" data-chap-card="${escHtml(c.id)}">
          <div class="chapter-top">
            <div class="chap-num">${c.idx + 1}</div>
            <div class="chap-info" data-open-reader="${escHtml(c.id)}">
              <div class="chap-title">${escHtml(c.title)}</div>
              <div class="chap-meta">
                ${stBadge}
                ${offBadge}
                <span>~${c.est_min} dk · ${c.total_segments} paragraf</span>
              </div>
              ${pct > 0 && pct < 100 ? `<div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
            </div>
          </div>
          <div class="chap-actions">
            <button class="pill-btn primary sm" data-play-chap="${escHtml(c.id)}">▶ ${c.has_merged || isOff ? 'Dinle' : 'Hemen Dinle'}</button>
            <button class="pill-btn ghost sm" data-open-reader="${escHtml(c.id)}">📖 Metin</button>
            ${state.online && !c.has_merged ? `<button class="pill-btn secondary sm" data-gen-chap="${escHtml(c.id)}">⚡ Bölümü Hazırla</button>` : ''}
            ${state.online && c.has_merged && !isOff ? `<button class="pill-btn secondary sm" data-save-off="${escHtml(c.id)}">📱 Çevrimdışı Kaydet</button>` : ''}
            ${state.online && c.has_merged ? `<a class="pill-btn ghost sm" style="text-decoration:none" href="${escHtml(mp3Href)}">⬇ MP3</a>` : ''}
            ${state.online && c.has_merged && state.info?.telegram_ready ? `<button class="pill-btn ghost sm" data-tg-chap="${escHtml(c.id)}">✈ Telegram</button>` : ''}
            ${state.online && c.has_merged ? `<button class="pill-btn ghost sm" data-regen-chap="${escHtml(c.id)}" title="Seçili sesle baştan üret">↻ Yenile</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    chList.querySelectorAll('[data-open-reader]').forEach((el) => {
      el.addEventListener('click', () => openReader(el.dataset.openReader));
    });
    chList.querySelectorAll('[data-play-chap]').forEach((el) => {
      el.addEventListener('click', () => startListeningChapter(el.dataset.playChap, 0, 0));
    });
    chList.querySelectorAll('[data-gen-chap]').forEach((el) => {
      el.addEventListener('click', async () => {
        try {
          const r = await api(`/api/chapters/${el.dataset.genChap}/generate`, { method: 'POST' }, 15000);
          showToast(r.queued_segments ? `Bölüm üretim kuyruğunda (${r.queued_segments} paragraf)` : 'Bölüm hazır');
          refreshCurrentBookSoft();
        } catch (e) { showToast(e.message); }
      });
    });
    chList.querySelectorAll('[data-save-off]').forEach((el) => {
      el.addEventListener('click', () => saveChapterOffline(el.dataset.saveOff, el, false));
    });
    chList.querySelectorAll('[data-tg-chap]').forEach((el) => {
      el.addEventListener('click', () => sendChapterTelegram(el.dataset.tgChap, el));
    });
    chList.querySelectorAll('[data-regen-chap]').forEach((el) => {
      el.addEventListener('click', async () => {
        try {
          await api(`/api/chapters/${el.dataset.regenChap}/regenerate`, { method: 'POST' }, 15000);
          showToast('Bölüm seçili sesle yeniden üretiliyor...');
          refreshCurrentBookSoft();
        } catch (e) { showToast(e.message); }
      });
    });

    // Yer imleri listesi (online + yerel)
    const bmList = $('bookmarkList');
    const bms = (b.bookmarks && b.bookmarks.length) ? b.bookmarks : getLocalBookmarks(b.id);
    if (!bms.length) {
      bmList.innerHTML = `<div class="empty-state"><div class="empty-icon">★</div><h3>Yer imi yok</h3><p>Dinlerken veya okurken ★ butonuna basarak kaldığın önemli yerleri işaretleyebilirsin.</p></div>`;
    } else {
      bmList.innerHTML = bms.map((bm) => {
        const ch = b.chapters.find((x) => x.idx === bm.chapter_idx) || b.chapters[bm.chapter_idx];
        return `
          <div class="chapter-card">
            <div class="chapter-top">
              <div class="chap-num">★</div>
              <div class="chap-info">
                <div class="chap-title">${escHtml(ch ? ch.title : `Bölüm ${bm.chapter_idx + 1}`)} · ${fmtTime(bm.time_sec)}</div>
                <div class="chap-meta"><span>${escHtml(bm.note || `Paragraf ${bm.segment_idx + 1}`)}</span></div>
              </div>
            </div>
            <div class="chap-actions">
              <button class="pill-btn primary sm" data-jump-bm="${escHtml(String(bm.id))}">▶ Buradan Dinle</button>
              ${state.online && !String(bm.id).startsWith('local_') ? `<button class="pill-btn danger sm" data-del-bm="${escHtml(String(bm.id))}">Sil</button>` : ''}
            </div>
          </div>
        `;
      }).join('');

      bmList.querySelectorAll('[data-jump-bm]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const bm = bms.find((x) => String(x.id) === btn.dataset.jumpBm);
          if (!bm) return;
          const ch = b.chapters.find((x) => x.idx === bm.chapter_idx) || b.chapters[bm.chapter_idx];
          if (ch) startListeningChapter(ch.id, bm.segment_idx, bm.time_sec);
        });
      });
      bmList.querySelectorAll('[data-del-bm]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api(`/api/bookmarks/${btn.dataset.delBm}`, { method: 'DELETE' }, 10000);
          showToast('Yer imi silindi');
          refreshCurrentBookSoft();
        });
      });
    }
  }

  async function refreshCurrentBookSoft() {
    if (!state.currentBook || !state.online) return;
    try {
      const bd = await api(`/api/books/${state.currentBook.id}`, {}, 4500);
      bd.cover_url = bd.cover_url ? Conn.mediaUrl(bd.cover_url) : './icons/icon-192.png';
      state.currentBook = bd;
      if (state.view === 'book') renderBookDetail();
    } catch {}
  }

  // ── Çevrimdışı Kaydetme (IndexedDB) & Telegram Gönderme ──────────────────
  async function fetchAsDataUrl(url) {
    if (!url || url.startsWith('data:')) return url || '';
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      return await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onloadend = () => resolve(fr.result || '');
        fr.readAsDataURL(blob);
      });
    } catch {
      return '';
    }
  }

  async function saveChapterOffline(chapterId, btnEl, silent = false) {
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'İndiriliyor...';
    }
    try {
      const ch = await api(`/api/chapters/${chapterId}`, {}, 10000);
      if (!ch.has_merged) throw new Error('Bölüm henüz tam hazır değil.');
      const resp = await fetch(Conn.mediaUrl(`/api/chapters/${chapterId}/audio`));
      if (!resp.ok) throw new Error('Ses dosyası indirilemedi.');
      const blob = await resp.blob();
      const b = state.currentBook;
      const coverDataUrl = await fetchAsDataUrl(b?.cover_url || '');
      await OfflineDB.put({
        chapterId,
        bookId: ch.book_id,
        bookTitle: b ? b.title : 'Sesli Kitap',
        author: b ? b.author : '',
        chapterIdx: ch.idx,
        chapterTitle: ch.title,
        coverDataUrl,
        durationSec: ch.duration_sec || 0,
        segments: ch.segments || [],
        blob,
        savedAt: Date.now(),
      });
      await refreshOfflineMap();
      if (!silent) {
        showToast("Telefona çevrimdışı kaydedildi! PC kapalıyken bile çalar.");
        if (state.view === 'book') renderBookDetail();
      }
    } catch (e) {
      if (!silent) showToast(e.message || 'Kaydedilemedi');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = '📱 Çevrimdışı Kaydet';
      }
      if (silent) throw e;
    }
  }

  async function sendChapterTelegram(chapterId, btnEl) {
    const oldTxt = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = 'Gönderiliyor...';
    try {
      await api(`/api/chapters/${chapterId}/telegram`, { method: 'POST' }, 120000);
      showToast("Bölüm Telegram'ına gönderildi! 🎧");
    } catch (e) {
      showToast(e.message || 'Telegram gönderimi başarısız');
    } finally {
      btnEl.disabled = false;
      btnEl.textContent = oldTxt;
    }
  }

  // ── Okuyucu Görünümü ─────────────────────────────────────────────────────
  async function openReader(chapterId) {
    let ch = null;
    const offRec = state.offlineMap.get(chapterId) || (await OfflineDB.get(chapterId).catch(() => null));
    if (state.online) {
      try { ch = await api(`/api/chapters/${chapterId}`, {}, 5000); } catch {}
    }
    if (!ch && offRec) {
      ch = {
        id: offRec.chapterId,
        book_id: offRec.bookId,
        idx: offRec.chapterIdx,
        title: offRec.chapterTitle,
        has_merged: true,
        duration_sec: offRec.durationSec,
        segments: offRec.segments || [],
      };
      if (!state.currentBook) {
        state.currentBook = {
          id: offRec.bookId,
          title: offRec.bookTitle,
          author: offRec.author || '',
          cover_url: offRec.coverDataUrl || './icons/icon-192.png',
          chapters: [ch],
        };
      }
    }
    if (!ch) {
      showToast('Bölüm yüklenemedi.');
      return;
    }
    state.currentChapter = ch;
    renderReader();
    setView('reader');
  }

  function renderReader() {
    const ch = state.currentChapter;
    if (!ch) return;
    $('readerChapTitle').textContent = ch.title;
    $('topSub').textContent = ch.title;
    const box = $('readerParagraphs');
    const isPlayingThis = state.player.chapterId === ch.id;

    box.innerHTML = (ch.segments || []).map((s) => {
      const isAct = isPlayingThis && state.player.segIdx === s.idx;
      const cls = [
        'para-item',
        s.status === 'ready' || ch.has_merged ? 'ready' : '',
        s.status === 'generating' ? 'generating' : '',
        isAct ? 'active' : '',
      ].filter(Boolean).join(' ');
      const tag = isAct
        ? `<span class="para-tag">● Okunuyor</span>`
        : s.status === 'generating'
          ? `<span class="para-tag">⏳ Seslendiriliyor...</span>`
          : '';
      return `<p class="${cls}" data-seg-idx="${s.idx}">${escHtml(s.text)}${tag}</p>`;
    }).join('');

    box.querySelectorAll('.para-item').forEach((p) => {
      p.addEventListener('click', () => {
        const idx = parseInt(p.dataset.segIdx, 10);
        startListeningChapter(ch.id, idx, -1);
      });
    });
  }

  function highlightActiveParagraph(scrollIfAllowed = true) {
    if (state.view !== 'reader' || !state.currentChapter) return;
    if (state.currentChapter.id !== state.player.chapterId) return;
    const activeIdx = state.player.segIdx;
    let activeEl = null;
    document.querySelectorAll('#readerParagraphs .para-item').forEach((el) => {
      const idx = parseInt(el.dataset.segIdx, 10);
      const isAct = idx === activeIdx;
      el.classList.toggle('active', isAct);
      if (isAct) activeEl = el;
    });

    if (activeEl && scrollIfAllowed) {
      const recentlyScrolled = Date.now() - state.reader.userScrolledAt < 6500;
      if (!recentlyScrolled) {
        activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('btnJumpActive').classList.add('hidden');
      } else {
        $('btnJumpActive').classList.remove('hidden');
      }
    }
  }

  // ── Oynatıcı Motoru (Çevrimdışı Blob / Kesintisiz MP3 / Canlı Akış) ──────
  function releaseBlobUrl() {
    if (state.activeBlobUrl) {
      URL.revokeObjectURL(state.activeBlobUrl);
      state.activeBlobUrl = null;
    }
  }

  async function playOfflineChapter(chapterId) {
    const rec = await OfflineDB.get(chapterId);
    if (!rec) {
      showToast('Çevrimdışı kayıt bulunamadı.');
      return;
    }
    state.offlineMap.set(chapterId, rec);
    await startListeningChapter(chapterId, 0, 0);
    openFullPlayer();
  }

  async function startListeningChapter(chapterId, segIdx = 0, seekSec = 0) {
    const offRec = state.offlineMap.get(chapterId) || (await OfflineDB.get(chapterId).catch(() => null));
    let ch = null;
    if (state.online) {
      try { ch = await api(`/api/chapters/${chapterId}`, {}, 5000); } catch {}
    }

    const p = state.player;
    p.waitingSegIdx = null;

    if (offRec) {
      // 1. Öncelik: Telefondaki Çevrimdışı Kayıt (0 ağ trafiği, PC kapalıyken bile çalışır!)
      releaseBlobUrl();
      state.activeBlobUrl = URL.createObjectURL(offRec.blob);
      p.bookId = offRec.bookId;
      p.bookTitle = offRec.bookTitle;
      p.author = offRec.author || '';
      p.coverUrl = offRec.coverDataUrl || './icons/icon-192.png';
      p.chapterId = chapterId;
      p.chapterIdx = offRec.chapterIdx || 0;
      p.chapterTitle = offRec.chapterTitle;
      p.segments = (ch && ch.segments?.length ? ch.segments : offRec.segments) || [];
      p.mode = 'offline';
      p.segIdx = Math.max(0, Math.min(segIdx, Math.max(0, p.segments.length - 1)));

      audioEl.src = state.activeBlobUrl;
      applyPlaybackSpeed(p.speed);
      const targetTime = seekSec >= 0 ? seekSec : (p.segments[p.segIdx]?.start_sec || 0);
      audioEl.onloadedmetadata = () => {
        if (targetTime > 0 && targetTime < audioEl.duration) audioEl.currentTime = targetTime;
        audioEl.play().catch(() => {});
        updateMediaSession();
      };
      audioEl.load();
      updatePlayerUI();
      highlightActiveParagraph(true);
      return;
    }

    if (!ch) {
      showToast('PC kapalı ve bu bölüm çevrimdışı kaydedilmemiş.');
      return;
    }

    if (!state.currentBook || state.currentBook.id !== ch.book_id) {
      try {
        const bd = await api(`/api/books/${ch.book_id}`, {}, 5000);
        bd.cover_url = bd.cover_url ? Conn.mediaUrl(bd.cover_url) : './icons/icon-192.png';
        state.currentBook = bd;
      } catch {}
    }
    const b = state.currentBook;
    p.bookId = ch.book_id;
    p.bookTitle = b ? b.title : 'Sesli Kitap';
    p.author = b ? b.author : '';
    p.coverUrl = (b && b.cover_url) || './icons/icon-192.png';
    p.chapterId = ch.id;
    p.chapterIdx = ch.idx;
    p.chapterTitle = ch.title;
    p.segments = ch.segments || [];
    p.segIdx = Math.max(0, Math.min(segIdx, Math.max(0, p.segments.length - 1)));

    if (ch.has_merged) {
      releaseBlobUrl();
      p.mode = 'merged';
      const targetTime = seekSec >= 0 ? seekSec : (p.segments[p.segIdx]?.start_sec || 0);
      const srcUrl = Conn.mediaUrl(`/api/chapters/${ch.id}/audio`);
      if (audioEl.src !== new URL(srcUrl, location.href).href) {
        audioEl.src = srcUrl;
        audioEl.onloadedmetadata = () => {
          if (targetTime > 0 && targetTime < audioEl.duration) audioEl.currentTime = targetTime;
          audioEl.play().catch(() => {});
          updateMediaSession();
        };
        audioEl.load();
      } else {
        if (targetTime >= 0) audioEl.currentTime = targetTime;
        audioEl.play().catch(() => {});
      }
      applyPlaybackSpeed(p.speed);
      updatePlayerUI();
      highlightActiveParagraph(true);
      return;
    }

    releaseBlobUrl();
    p.mode = 'segment';
    await playLiveSegment(p.segIdx);
  }

  async function playLiveSegment(segIdx) {
    const p = state.player;
    if (!p.chapterId || segIdx >= p.segments.length) {
      showToast('Bölüm sonu.');
      return;
    }
    p.segIdx = segIdx;
    updatePlayerUI();
    highlightActiveParagraph(true);

    try {
      const res = await api(`/api/chapters/${p.chapterId}/segments/${segIdx}/request`, { method: 'POST' }, 15000);
      if (res.status === 'ready' && res.audio_url) {
        p.waitingSegIdx = null;
        $('synthBanner').classList.add('hidden');
        audioEl.onloadedmetadata = null;
        audioEl.src = Conn.mediaUrl(`${res.audio_url}?t=${Date.now()}`);
        applyPlaybackSpeed(p.speed);
        audioEl.play().catch(() => {});
        updateMediaSession();
      } else {
        p.waitingSegIdx = segIdx;
        audioEl.pause();
        $('synthBannerText').textContent = `${state.info?.voice_engine || 'Yazgı Erkek 1'} paragraf ${segIdx + 1}/${p.segments.length} seslendiriyor (~3 sn)...`;
        $('synthBanner').classList.remove('hidden');
      }
    } catch (e) {
      showToast(e.message || 'Ses istemi başarısız.');
    }
  }

  function updatePlayerUI() {
    const p = state.player;
    if (!p.chapterId) return;
    $('miniPlayer').classList.remove('hidden');
    $('miniCover').src = p.coverUrl || './icons/icon-192.png';
    $('miniTitle').textContent = p.bookTitle;
    $('miniSub').textContent = `${p.chapterTitle}${p.mode === 'offline' ? ' · Çevrimdışı' : ''}`;

    $('fpCover').src = p.coverUrl || './icons/icon-192.png';
    $('fpBookTitle').textContent = p.bookTitle;
    $('fpChapterTitle').textContent = p.chapterTitle;
    $('fpAuthor').textContent = `${p.author} · ${state.info?.voice_engine || 'Yazgı Erkek 1'}`;
    $('fpModeBadge').textContent =
      p.mode === 'offline' ? 'Çevrimdışı · Telefon Hafızası' : p.mode === 'segment' ? 'Canlı Paragraf Akışı' : `${state.info?.voice_engine || 'Yazgı Erkek 1'} · Yerel HD`;

    const curSeg = p.segments[p.segIdx];
    $('fpLiveSnippet').textContent = curSeg ? `“${curSeg.text}”` : '';

    const icon = audioEl.paused ? '▶' : '⏸';
    $('btnMiniPlay').textContent = icon;
    $('btnFpPlay').textContent = icon;
  }

  function openFullPlayer() {
    if (!state.player.chapterId) return;
    updatePlayerUI();
    $('fullPlayer').classList.remove('hidden');
  }

  function closeFullPlayer() {
    $('fullPlayer').classList.add('hidden');
  }

  function togglePlayPause() {
    if (!state.player.chapterId) return;
    if (state.player.waitingSegIdx !== null) {
      showToast('Paragraf hazırlanıyor, saniyeler içinde başlayacak...');
      return;
    }
    if (audioEl.paused) audioEl.play().catch(() => {});
    else audioEl.pause();
  }

  function seekDelta(deltaSec) {
    if (!audioEl.duration || !isFinite(audioEl.duration)) return;
    audioEl.currentTime = Math.max(0, Math.min(audioEl.duration - 0.5, audioEl.currentTime + deltaSec));
  }

  async function stepChapter(delta) {
    const b = state.currentBook;
    if (!b || !b.chapters) return;
    const curPos = b.chapters.findIndex((c) => c.id === state.player.chapterId);
    const nextPos = (curPos >= 0 ? curPos : state.player.chapterIdx) + delta;
    if (nextPos < 0 || nextPos >= b.chapters.length) {
      showToast(delta > 0 ? 'Kitabın son bölümü.' : 'İlk bölümdesin.');
      return;
    }
    const nextCh = b.chapters[nextPos];
    await startListeningChapter(nextCh.id, 0, 0);
    if (state.view === 'reader') await openReader(nextCh.id);
  }

  function persistProgress(force = false) {
    const p = state.player;
    if (!p.bookId) return;
    const now = Date.now();
    if (!force && now - p.lastProgressPush < 5000) return;
    p.lastProgressPush = now;
    const payload = {
      chapter_idx: p.chapterIdx,
      segment_idx: p.segIdx,
      time_sec: p.mode === 'segment' ? 0 : (audioEl.currentTime || 0),
    };
    try {
      localStorage.setItem(`sk_prog_${p.bookId}`, JSON.stringify(payload));
    } catch {}
    if (state.online && Conn.hasEndpoint()) {
      fetch(Conn.apiUrl(`/api/books/${p.bookId}/progress`), {
        method: 'POST',
        headers: Conn.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      }).catch(() => {});
    }
  }

  // ── MediaSession (Kilit Ekranı & Bluetooth Kulaklık Kontrolü) ───────────
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const p = state.player;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: p.chapterTitle || p.bookTitle,
        artist: `${p.author || 'Sesli Kitap'}`,
        album: p.bookTitle,
        artwork: [{ src: p.coverUrl || './icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
      });
      navigator.mediaSession.setActionHandler('play', () => audioEl.play());
      navigator.mediaSession.setActionHandler('pause', () => audioEl.pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => seekDelta(-15));
      navigator.mediaSession.setActionHandler('seekforward', () => seekDelta(15));
      navigator.mediaSession.setActionHandler('previoustrack', () => stepChapter(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepChapter(1));
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime != null && isFinite(audioEl.duration)) {
          audioEl.currentTime = details.seekTime;
        }
      });
    } catch {}
  }

  // ── Audio Olayları ───────────────────────────────────────────────────────
  audioEl.addEventListener('play', () => {
    updatePlayerUI();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  audioEl.addEventListener('pause', () => {
    updatePlayerUI();
    persistProgress(true);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });

  audioEl.addEventListener('timeupdate', () => {
    const p = state.player;
    const cur = audioEl.currentTime || 0;
    const dur = isFinite(audioEl.duration) ? audioEl.duration : 0;

    if (dur > 0 && !p.seeking) {
      const pct = (cur / dur) * 100;
      $('miniProgressFill').style.width = `${pct}%`;
      $('fpSeek').max = dur;
      $('fpSeek').value = cur;
      $('fpTimeCur').textContent = fmtTime(cur);
      $('fpTimeTot').textContent = fmtTime(dur);
    }

    if ((p.mode === 'merged' || p.mode === 'offline') && p.segments.length) {
      const found = p.segments.find((s) => cur >= (s.start_sec || 0) - 0.15 && cur < (s.end_sec || 0) + 0.35);
      if (found && found.idx !== p.segIdx) {
        p.segIdx = found.idx;
        $('fpLiveSnippet').textContent = `“${found.text}”`;
        highlightActiveParagraph(true);
      }
    }

    if (p.sleepEndTs > 0) {
      const rem = p.sleepEndTs - Date.now();
      if (rem <= 0) {
        p.sleepEndTs = 0;
        p.sleepIdx = 0;
        $('fpSleepVal').textContent = 'Kapalı';
        $('fpSleepBadge').classList.add('hidden');
        audioEl.pause();
        showToast('Uyku zamanlayıcısı doldu, duraklatıldı 🌙');
      } else {
        $('fpSleepBadge').textContent = `🌙 ${fmtTime(rem / 1000)}`;
        $('fpSleepBadge').classList.remove('hidden');
      }
    }

    persistProgress(false);
  });

  audioEl.addEventListener('ended', async () => {
    const p = state.player;
    if (p.mode === 'segment' && p.segIdx + 1 < p.segments.length) {
      await playLiveSegment(p.segIdx + 1);
      return;
    }
    if (SLEEP_MODES[p.sleepIdx]?.id === 'chapter') {
      p.sleepIdx = 0;
      $('fpSleepVal').textContent = 'Kapalı';
      $('fpSleepBadge').classList.add('hidden');
      showToast('Uyku zamanlayıcısı: Bölüm sonunda duraklatıldı 🌙');
      return;
    }
    await stepChapter(1);
  });

  // ── Yer İmi Ekleme (PC kapalıyken bile çalışır!) ─────────────────────────
  async function addCurrentBookmark() {
    const p = state.player;
    if (!p.bookId) {
      showToast('Önce bir kitap aç.');
      return;
    }
    const segTxt = p.segments[p.segIdx]?.text || '';
    const defaultNote = segTxt.slice(0, 65) + (segTxt.length > 65 ? '...' : '');
    const bmPayload = {
      chapter_idx: p.chapterIdx,
      segment_idx: p.segIdx,
      time_sec: p.mode === 'segment' ? 0 : (audioEl.currentTime || 0),
      note: defaultNote,
    };
    saveLocalBookmark(p.bookId, bmPayload);
    if (state.online) {
      try {
        await api(`/api/books/${p.bookId}/bookmarks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bmPayload),
        }, 10000);
        refreshCurrentBookSoft();
      } catch {}
    } else if (state.currentBook) {
      state.currentBook.bookmarks = getLocalBookmarks(p.bookId);
      if (state.view === 'book') renderBookDetail();
    }
    showToast('Yer imi eklendi ★');
  }

  // ── Motor & Kuyruk Canlı Takibi ──────────────────────────────────────────
  async function pollEngine() {
    if (!Conn.hasEndpoint()) return;
    try {
      const st = await api('/api/status', {}, 3500);
      state.engineStatus = st;
      if (!state.online) {
        setOnlineState(true);
        await loadServerInfo();
        await loadLibrary();
      }

      const activeCount = (st.queue_size || 0) + (st.active_job ? 1 : 0);
      const badge = $('navQueueDot');
      if (activeCount > 0) {
        badge.textContent = String(activeCount);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }

      if (state.view === 'queue') renderEngineStatus(st);

      const p = state.player;
      if (p.waitingSegIdx !== null && p.chapterId) {
        const ch = await api(`/api/chapters/${p.chapterId}`, {}, 4500);
        p.segments = ch.segments || p.segments;
        if (state.currentChapter && state.currentChapter.id === ch.id) {
          state.currentChapter = ch;
          if (state.view === 'reader') updateReaderSegmentBadges(ch);
        }
        const target = ch.segments?.[p.waitingSegIdx];
        if (target && target.status === 'ready' && target.audio_url) {
          const readyIdx = p.waitingSegIdx;
          p.waitingSegIdx = null;
          $('synthBanner').classList.add('hidden');
          audioEl.onloadedmetadata = null;
          audioEl.src = Conn.mediaUrl(`${target.audio_url}?t=${Date.now()}`);
          applyPlaybackSpeed(p.speed);
          audioEl.play().catch(() => {});
          updateMediaSession();
          updatePlayerUI();
          highlightActiveParagraph(true);
          if (readyIdx + 1 < p.segments.length) {
            api(`/api/chapters/${p.chapterId}/segments/${readyIdx + 1}/request`, { method: 'POST' }, 8000).catch(() => {});
          }
        }
      } else if (st.active_job) {
        if (state.view === 'book' && state.currentBook && st.active_job.book_id === state.currentBook.id) {
          refreshCurrentBookSoft();
        }
        if (state.view === 'reader' && state.currentChapter && st.active_job.chapter_id === state.currentChapter.id) {
          const ch = await api(`/api/chapters/${state.currentChapter.id}`, {}, 4500);
          state.currentChapter = ch;
          updateReaderSegmentBadges(ch);
        }
      }
    } catch {
      if (state.online) setOnlineState(false);
    }
  }

  function updateReaderSegmentBadges(ch) {
    document.querySelectorAll('#readerParagraphs .para-item').forEach((el) => {
      const idx = parseInt(el.dataset.segIdx, 10);
      const s = ch.segments?.[idx];
      if (!s) return;
      el.classList.toggle('ready', s.status === 'ready' || ch.has_merged);
      el.classList.toggle('generating', s.status === 'generating');
    });
  }

  function renderEngineStatus(st) {
    const badge = $('gpuBadge');
    const stateLabel = {
      unloaded: 'Beklemede',
      loading: 'Yükleniyor...',
      ready: st.active_job ? 'Seslendiriliyor' : 'Hazır',
      error: 'Hata',
    }[st.model_state] || st.model_state;
    badge.textContent = stateLabel;
    badge.className = `status-pill ${st.active_job ? 'generating' : st.model_state === 'ready' ? 'ready' : ''}`;

    $('btnQueueToggle').textContent = st.paused ? 'Devam Et' : 'Duraklat';

    const job = st.active_job;
    $('engineStats').innerHTML = `
      <div class="stat-box">
        <div class="stat-label">Seçili Ses</div>
        <div class="stat-val">${escHtml(st.voice_label || 'Yazgı Erkek 1')}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Kuyruk</div>
        <div class="stat-val">${st.queue_size} paragraf ${st.est_queue_min ? `(~${st.est_queue_min} dk)` : ''}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Ortalama Hız</div>
        <div class="stat-val">${st.avg_sec_per_segment} sn / paragraf</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Son Kullanılan</div>
        <div class="stat-val">${escHtml(st.last_engine_used || 'Yazgı Erkek 1')}</div>
      </div>
      ${job ? `
        <div class="stat-box wide">
          <div class="stat-label">Şu An Üretiliyor · Paragraf ${job.seg_idx + 1}/${job.total_segs}</div>
          <div class="stat-val" style="font-size:13.5px;margin-bottom:4px;">${escHtml(job.book_title)} — ${escHtml(job.chapter_title)}</div>
          <div class="muted-text">“${escHtml(job.text_preview)}...”</div>
        </div>
      ` : ''}
      ${st.model_error ? `<div class="stat-box wide" style="color:var(--accent)">${escHtml(st.model_error)}</div>` : ''}
    `;
  }

  // ── Ayarlar & QR Modal ───────────────────────────────────────────────────
  let voiceCatalog = [];
  async function loadSettingsUI() {
    $('setServerUrl').value = Conn.serverUrl || '';
    $('setAuthToken').value = Conn.token || '';
    setOnlineState(state.online);
    if (!state.online) return;
    try {
      const [cfg, voices] = await Promise.all([api('/api/settings', {}, 5000), api('/api/voices', {}, 5000)]);
      voiceCatalog = voices;
      const sel = $('setVoice');
      sel.innerHTML = voices.map((v) =>
        `<option value="${escHtml(v.id)}">${escHtml(v.name)}</option>`
      ).join('');
      sel.value = voices.some((v) => v.id === cfg.voice_profile) ? cfg.voice_profile : 'yazgi_male01';
      const curV = voices.find((v) => v.id === sel.value);
      $('setVoiceDesc').textContent = curV ? curV.desc : '';
      const yTemp = cfg.yazgi_temp || '0.75';
      $('setYazgiTemp').value = yTemp;
      $('setYazgiTempVal').textContent = yTemp;
      $('setMaster').checked = cfg.master !== '0';
      $('setTgNotify').checked = cfg.telegram_auto_notify === '1';
    } catch {}
  }

  async function loadServerInfo() {
    try {
      state.info = await api('/api/info', {}, 4500);
      if (state.info.qr_svg) $('qrBox').innerHTML = state.info.qr_svg;
      const shownUrl = state.info.connect_url || state.info.pwa_url || state.info.lan_url;
      if (shownUrl) $('lanUrlText').textContent = state.info.pwa_url || shownUrl;
      const tInfo = $('tunnelStateInfo');
      if (tInfo) {
        if (state.info.tunnel_status === 'ready' && state.info.tunnel_url) {
          tInfo.innerHTML = `🟢 <strong>HTTPS Bulut Tüneli Aktif!</strong> QR kodu okut veya Telegram'a gönder — telefonun evden/yoldan bile güvenle bağlanır.`;
        } else if (state.info.tunnel_status === 'starting') {
          tInfo.textContent = '⏳ HTTPS Bulut tüneli başlatılıyor (birkaç saniye içinde hazır)...';
        } else {
          tInfo.textContent = `Yerel Wi-Fi adresi: ${state.info.lan_url}`;
        }
      }
    } catch {}
  }

  // ── Olay Dinleyicileri ───────────────────────────────────────────────────
  function bindEvents() {
    $('btnBack').onclick = () => {
      if (state.view === 'reader' && state.currentBook) setView('book');
      else setView('library');
    };

    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.nav;
        if (target === 'reader') {
          if (state.currentChapter) {
            renderReader();
            setView('reader');
          } else if (state.player.chapterId) {
            openReader(state.player.chapterId);
          } else if (state.books.length) {
            openBook(state.books[0].id, false);
          } else {
            showToast('Önce bir kitap ekle veya seç.');
          }
        } else if (target === 'library') {
          loadLibrary();
          setView('library');
        } else {
          setView(target);
        }
      });
    });

    document.querySelectorAll('[data-booktab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('[data-booktab]').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        const isCh = tab.dataset.booktab === 'chapters';
        $('chapterList').classList.toggle('hidden', !isCh);
        $('bookmarkList').classList.toggle('hidden', isCh);
      });
    });

    const openAdd = () => {
      if (!state.online) {
        showToast('Yeni kitap eklemek için PC açık ve bağlı olmalı.');
        setView('settings');
        return;
      }
      $('modalAdd').classList.remove('hidden');
    };
    $('btnAddBook').onclick = openAdd;
    $('btnEmptyAdd').onclick = openAdd;

    document.querySelectorAll('[data-addtab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('[data-addtab]').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        const isFile = tab.dataset.addtab === 'file';
        $('formUpload').classList.toggle('hidden', !isFile);
        $('formPaste').classList.toggle('hidden', isFile);
      });
    });

    $('inpBookFile').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      $('dzFileName').textContent = f ? `${f.name} (${(f.size / 1024).toFixed(0)} KB)` : 'EPUB, PDF, DOCX veya TXT seç';
    });

    $('formUpload').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = $('inpBookFile').files?.[0];
      if (!f) { showToast('Lütfen bir kitap dosyası seç.'); return; }
      const btn = $('btnSubmitUpload');
      btn.disabled = true;
      btn.textContent = 'Kitap ayrıştırılıyor (taranmış PDF ise OCR 1–3 dk sürebilir)...';
      try {
        const fd = new FormData();
        fd.append('file', f);
        fd.append('title', $('inpUpTitle').value.trim());
        fd.append('author', $('inpUpAuthor').value.trim());
        const created = await api('/api/books/upload', { method: 'POST', body: fd }, 600000);
        $('modalAdd').classList.add('hidden');
        $('formUpload').reset();
        $('dzFileName').textContent = 'EPUB, PDF, DOCX veya TXT seç';
        showToast(`"${created.title}" eklendi!`);
        await loadLibrary();
        await openBook(created.id, false);
      } catch (err) {
        showToast(err.message || 'Yükleme başarısız.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Kitaplığa Ekle';
      }
    });

    $('formPaste').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('btnSubmitPaste');
      btn.disabled = true;
      btn.textContent = 'Ekleniyor...';
      try {
        const created = await api('/api/books/paste', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: $('inpPasteTitle').value.trim(),
            author: $('inpPasteAuthor').value.trim() || 'Kişisel Metin',
            text: $('inpPasteText').value,
          }),
        }, 30000);
        $('modalAdd').classList.add('hidden');
        $('formPaste').reset();
        showToast(`"${created.title}" kitaplığa eklendi!`);
        await loadLibrary();
        await openBook(created.id, false);
      } catch (err) {
        showToast(err.message || 'Metin eklenemedi.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Metni Kitaplığa Ekle';
      }
    });

    // QR Modal & Telegram 1-Tıkla Bağlantı
    $('btnPhoneQR').onclick = async () => {
      await loadServerInfo();
      $('modalQR').classList.remove('hidden');
    };
    $('btnSendTgLink').onclick = async () => {
      const btn = $('btnSendTgLink');
      btn.disabled = true;
      btn.textContent = 'Gönderiliyor...';
      try {
        await api('/api/send-connect-link', { method: 'POST' }, 20000);
        showToast("Bağlantı linki Telegram'ına gönderildi! ✈");
      } catch (e) {
        showToast(e.message || 'Gönderilemedi');
      } finally {
        btn.disabled = false;
        btn.textContent = "✈ 1-Tıkla Bağlantıyı Telegram'a Gönder";
      }
    };
    $('btnCopyLan').onclick = async () => {
      const txt = state.info?.connect_url || $('lanUrlText').textContent;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Bağlantı linki kopyalandı!');
      } catch {
        showToast(txt);
      }
    };

    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) bg.classList.add('hidden');
      });
    });

    // Okuyucu araçları
    $('btnFontDec').onclick = () => applyFontSize(state.reader.fontSize - 2);
    $('btnFontInc').onclick = () => applyFontSize(state.reader.fontSize + 2);
    $('btnThemeCycle').onclick = () => {
      const next = THEMES[(THEMES.indexOf(state.reader.theme) + 1) % THEMES.length];
      applyTheme(next);
    };
    $('btnReaderBookmark').onclick = addCurrentBookmark;
    $('btnJumpActive').onclick = () => {
      state.reader.userScrolledAt = 0;
      highlightActiveParagraph(true);
    };
    window.addEventListener('scroll', () => {
      if (state.view === 'reader') state.reader.userScrolledAt = Date.now();
    }, { passive: true });

    // Mini & Tam ekran oynatıcı
    $('miniCover').onclick = openFullPlayer;
    $('miniMeta').onclick = openFullPlayer;
    $('btnMiniPlay').onclick = togglePlayPause;
    $('btnMiniBack15').onclick = () => seekDelta(-15);

    $('btnFpClose').onclick = closeFullPlayer;
    $('btnFpToReader').onclick = async () => {
      closeFullPlayer();
      if (state.player.chapterId) await openReader(state.player.chapterId);
    };
    $('btnFpPlay').onclick = togglePlayPause;
    $('btnFpBack15').onclick = () => seekDelta(-15);
    $('btnFpFwd15').onclick = () => seekDelta(15);
    $('btnFpPrevChap').onclick = () => stepChapter(-1);
    $('btnFpNextChap').onclick = () => stepChapter(1);

    $('fpSeek').addEventListener('input', () => {
      state.player.seeking = true;
      $('fpTimeCur').textContent = fmtTime(parseFloat($('fpSeek').value));
    });
    $('fpSeek').addEventListener('change', () => {
      audioEl.currentTime = parseFloat($('fpSeek').value);
      state.player.seeking = false;
    });

    $('btnFpSpeed').onclick = () => {
      const curIdx = SPEEDS.findIndex((s) => Math.abs(s - state.player.speed) < 0.02);
      const next = SPEEDS[(curIdx + 1) % SPEEDS.length];
      applyPlaybackSpeed(next);
      showToast(`Okuma hızı: ${next}x`);
    };

    $('btnFpSleep').onclick = () => {
      const p = state.player;
      p.sleepIdx = (p.sleepIdx + 1) % SLEEP_MODES.length;
      const m = SLEEP_MODES[p.sleepIdx];
      $('fpSleepVal').textContent = m.label;
      if (m.mins > 0) {
        p.sleepEndTs = Date.now() + m.mins * 60 * 1000;
        $('fpSleepBadge').textContent = `🌙 ${m.label}`;
        $('fpSleepBadge').classList.remove('hidden');
      } else {
        p.sleepEndTs = 0;
        if (m.id === 'chapter') {
          $('fpSleepBadge').textContent = '🌙 Bölüm Sonu';
          $('fpSleepBadge').classList.remove('hidden');
        } else {
          $('fpSleepBadge').classList.add('hidden');
        }
      }
      showToast(`Uyku zamanlayıcısı: ${m.label}`);
    };

    $('btnFpBookmark').onclick = addCurrentBookmark;

    // Kuyruk kontrolleri
    $('btnQueueToggle').onclick = async () => {
      if (!state.online) return;
      const paused = state.engineStatus?.paused;
      await api(paused ? '/api/queue/resume' : '/api/queue/pause', { method: 'POST' }, 8000);
      pollEngine();
    };
    $('btnQueueClear').onclick = async () => {
      if (!state.online) return;
      await api('/api/queue/clear', { method: 'POST' }, 8000);
      showToast('Kuyruk temizlendi.');
      pollEngine();
    };
    $('btnUnloadVram').onclick = async () => {
      if (!state.online) return;
      await api('/api/engine/unload', { method: 'POST' }, 8000);
      showToast('GPU belleği boşaltıldı.');
      pollEngine();
    };

    // PC Bağlantı Ayarları
    $('btnSaveConn').onclick = async () => {
      Conn.serverUrl = $('setServerUrl').value.trim().replace(/\/+$/, '');
      Conn.token = $('setAuthToken').value.trim();
      localStorage.setItem('sk_server_url', Conn.serverUrl);
      localStorage.setItem('sk_auth_token', Conn.token);
      await loadServerInfo();
      await loadLibrary();
      await loadSettingsUI();
      showToast(state.online ? 'PC sunucusuna bağlandı ✓' : 'Sunucuya ulaşılamadı (PC kapalı olabilir)');
    };
    $('btnReconnect').onclick = async () => {
      await loadServerInfo();
      await loadLibrary();
      await loadSettingsUI();
      showToast(state.online ? 'Bağlantı aktif ✓' : 'PC şu an kapalı / erişilemiyor');
    };

    // Ses Ayarları
    $('setVoice').addEventListener('change', (e) => {
      const curV = voiceCatalog.find((v) => v.id === e.target.value);
      $('setVoiceDesc').textContent = curV ? curV.desc : '';
    });
    $('setYazgiTemp').addEventListener('input', (e) => {
      $('setYazgiTempVal').textContent = e.target.value;
    });
    $('btnSaveSettings').onclick = async () => {
      if (!state.online) { showToast('Ses ayarları için PC bağlı olmalı.'); return; }
      const payload = {
        voice_profile: $('setVoice').value,
        yazgi_temp: $('setYazgiTemp').value,
        master: $('setMaster').checked ? '1' : '0',
        telegram_auto_notify: $('setTgNotify').checked ? '1' : '0',
      };
      try {
        await api('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }, 10000);
        await loadServerInfo();
        showToast('Ses ayarları kaydedildi ✓ (Mevcut bölümü ↻ Yenile ile güncelleyebilirsin)');
      } catch (e) {
        showToast(e.message);
      }
    };
  }

  // ── Başlatma ─────────────────────────────────────────────────────────────
  async function init() {
    const gotNewConn = Conn.captureFromUrl();
    applyTheme(state.reader.theme);
    applyFontSize(state.reader.fontSize);
    applyPlaybackSpeed(state.player.speed);
    bindEvents();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    await Promise.all([loadServerInfo(), loadLibrary()]);
    if (gotNewConn && state.online) {
      showToast('Bilgisayarınla güvenli HTTPS bağlantısı kuruldu ✓');
    }
    pollEngine();
    setInterval(pollEngine, 3000);
  }

  init();
})();
