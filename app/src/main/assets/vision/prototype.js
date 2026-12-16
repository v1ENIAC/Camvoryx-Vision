// =========================================================================
    // UYGULAMA DURUMU (STATE)
    // =========================================================================
    const state = {
      isAuthenticated: false,
      authMode: 'login', // 'login' | 'register'
      activeTab: 'broadcast', // 'broadcast' | 'quality' | 'settings'
      broadcastStatus: 'off', // 'off' | 'connecting' | 'ready' | 'watching' | 'reconnecting'
      viewerCount: 0,
      selectedCamera: 'back', // 'back' | 'front'
      micEnabled: false,
      connectionProfile: 'normal', // 'normal' | 'slow'
      thermalWarning: false,
      updateStep: 'idle', // 'idle' | 'found' | 'downloading' | 'verified'
      backoffSeconds: 4,
      sdResolutions: [
        { id: '144p', label: '144p', enabled: true, fps: 5, maxFps: 15 },
        { id: '240p', label: '240p', enabled: false, fps: 7, maxFps: 15 },
        { id: '360p', label: '360p', enabled: true, fps: 10, maxFps: 24 },
        { id: '480p', label: '480p', enabled: true, fps: 15, maxFps: 30 },
      ],
      hdResolutions: [
        { id: '720p', label: '720p', enabled: true, fps: 10, maxFps: 30 },
        { id: '1080p', label: '1080p', enabled: true, fps: 7, maxFps: 30 },
        { id: '1440p', label: '1440p (2K)', enabled: false, fps: 5, maxFps: 15, backOnly: true },
        { id: '2160p', label: '2160p (4K)', enabled: false, fps: 2, maxFps: 5, backOnly: true },
      ],
      permissions: [
        { id: 'camera', name: 'Kamera', desc: 'İzleyici bağlandığında video yakalama', granted: false },
        { id: 'mic', name: 'Mikrofon', desc: 'Ses etkinse ortam sesi aktarımı', granted: false },
        { id: 'fgs', name: 'Ön Plan Servisi ve Bildirimler', desc: 'Ekran kilitliyken kesintisiz yayın', granted: false },
        { id: 'battery', name: 'Pil Optimizasyonu İstisnası', desc: 'Hazır beklemede bağlantının korunması', granted: false },
      ]
    };

    let backoffInterval = null;

    // =========================================================================
    // KARANLIK / AYDINLIK MOD KONTROLÜ
    // =========================================================================
    function toggleTheme() {
      const html = document.documentElement;
      const isDark = html.classList.toggle('dark');
      const thumb = document.getElementById('themeThumb');
      thumb.style.transform = isDark ? 'translateX(30px)' : 'translateX(0px)';
    }

    // =========================================================================
    // GİRİŞ & HESAP OLUŞTUR AKIŞI
    // =========================================================================
    function setAuthMode(mode) {
      state.authMode = mode;
      const loginBtn = document.getElementById('tabLoginBtn');
      const regBtn = document.getElementById('tabRegisterBtn');
      const extra = document.getElementById('registerExtraField');
      const submitText = document.querySelector('#authSubmitBtn span');

      if (mode === 'login') {
        loginBtn.className = 'py-2 text-xs font-bold rounded-[18px] bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm transition';
        regBtn.className = 'py-2 text-xs font-semibold rounded-[18px] text-slate-600 dark:text-slate-400 transition';
        extra.classList.add('hidden');
        submitText.textContent = 'Giriş Yap ve Cihazı Bağla';
      } else {
        regBtn.className = 'py-2 text-xs font-bold rounded-[18px] bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm transition';
        loginBtn.className = 'py-2 text-xs font-semibold rounded-[18px] text-slate-600 dark:text-slate-400 transition';
        extra.classList.remove('hidden');
        submitText.textContent = 'Hesap Oluştur ve Cihazı Kaydet';
      }
    }

    function togglePasswordVisibility() {
      const input = document.getElementById('authPassword');
      input.type = input.type === 'password' ? 'text' : 'password';
    }



    // =========================================================================
    // SEKME GEÇİŞLERİ
    // =========================================================================
    function switchTab(tabName) {
      state.activeTab = tabName;
      ['broadcast', 'quality', 'settings'].forEach(t => {
        const panel = document.getElementById(`tab-${t}`);
        const nav = document.getElementById(`nav-${t}`);
        if (t === tabName) {
          panel.classList.remove('hidden');
          nav.className = 'nav-tab py-2 rounded-[18px] bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex flex-col items-center gap-0.5 transition';
        } else {
          panel.classList.add('hidden');
          nav.className = 'nav-tab py-2 rounded-[18px] text-slate-500 dark:text-slate-400 flex flex-col items-center gap-0.5 transition';
        }
      });
    }

    // =========================================================================
    // YAYIN DURUM MAKİNESİ (Kapalı -> Bağlanıyor -> Hazır -> İzleniyor -> Y.B.)
    // =========================================================================



    function selectCamera(cam) {
      state.selectedCamera = cam;
      const backBtn = document.getElementById('camBackBtn');
      const frontBtn = document.getElementById('camFrontBtn');
      const hint = document.getElementById('cameraSpecHint');

      if (cam === 'back') {
        backBtn.className = 'p-3 rounded-[20px] border-2 border-emerald-500 bg-emerald-500/10 text-left transition';
        backBtn.querySelector('span:last-child').className = 'w-2 h-2 rounded-full bg-emerald-500';
        frontBtn.className = 'p-3 rounded-[20px] border-2 border-transparent bg-slate-100/90 dark:bg-slate-800/70 text-left transition';
        frontBtn.querySelector('span:last-child').className = 'w-2 h-2 rounded-full bg-transparent';
        hint.textContent = '4K/5fps • 1080p/30fps Destekli';
        document.getElementById('activeLensOverlayLabel').textContent = 'Arka Kamera (Ana Geniş Lens) Aktif';
      } else {
        frontBtn.className = 'p-3 rounded-[20px] border-2 border-emerald-500 bg-emerald-500/10 text-left transition';
        frontBtn.querySelector('span:last-child').className = 'w-2 h-2 rounded-full bg-emerald-500';
        backBtn.className = 'p-3 rounded-[20px] border-2 border-transparent bg-slate-100/90 dark:bg-slate-800/70 text-left transition';
        backBtn.querySelector('span:last-child').className = 'w-2 h-2 rounded-full bg-transparent';
        hint.textContent = 'Max 1080p (2K/4K Desteklemez)';
        document.getElementById('activeLensOverlayLabel').textContent = 'Ön Kamera Aktif';
      }
      renderResolutions();
    }

    function toggleMic() {
      state.micEnabled = !state.micEnabled;
      const btn = document.getElementById('micToggleBtn');
      const thumb = document.getElementById('micToggleThumb');
      btn.className = `relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${state.micEnabled ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'}`;
      thumb.className = `inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${state.micEnabled ? 'translate-x-6' : 'translate-x-1'}`;
    }

    function renderBroadcastUI() {
      const s = state.broadcastStatus;
      const pill = document.getElementById('broadcastStatusPill');
      const dot = document.getElementById('broadcastStatusDot');
      const text = document.getElementById('broadcastStatusText');
      const serverDot = document.getElementById('headerServerDot');
      const serverText = document.getElementById('headerServerText');
      const primaryBtn = document.getElementById('primaryBroadcastBtn');
      const primaryIcon = document.getElementById('primaryBroadcastIcon');
      const primaryLabel = document.getElementById('primaryBroadcastLabel');
      const viewerSimBar = document.getElementById('viewerSimBar');

      ['off', 'connecting', 'ready', 'watching', 'reconnecting'].forEach(v => {
        document.getElementById(`viewState-${v}`).classList.add('hidden');
      });
      document.getElementById(`viewState-${s}`).classList.remove('hidden');

      if (s === 'off') {
        pill.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
        dot.className = 'w-2.5 h-2.5 rounded-full bg-slate-400';
        text.textContent = 'Kapalı';
        serverDot.className = 'w-1.5 h-1.5 rounded-full bg-slate-400';
        serverText.textContent = 'Ubuntu: Beklemede';
        primaryBtn.className = 'w-full py-4 rounded-[24px] bg-emerald-500 hover:bg-emerald-600 active:scale-[0.99] text-white font-extrabold text-sm shadow-lg shadow-emerald-500/25 transition flex items-center justify-center gap-2.5';
        primaryIcon.textContent = '▶';
        primaryLabel.textContent = 'Yayını başlat';
        viewerSimBar.classList.add('hidden');
      } else if (s === 'connecting') {
        pill.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400';
        dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping';
        text.textContent = 'Sunucuya bağlanıyor';
        serverDot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse';
        serverText.textContent = 'Ubuntu: Bağlanıyor';
        primaryBtn.className = 'w-full py-4 rounded-[24px] bg-rose-500 hover:bg-rose-600 text-white font-extrabold text-sm shadow-lg shadow-rose-500/25 transition flex items-center justify-center gap-2.5';
        primaryIcon.textContent = '⏹';
        primaryLabel.textContent = 'Yayını durdur';
        viewerSimBar.classList.add('hidden');
      } else if (s === 'ready') {
        pill.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
        dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-500';
        text.textContent = 'Hazır';
        serverDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-500';
        serverText.textContent = 'Ubuntu: Bağlı';
        primaryBtn.className = 'w-full py-4 rounded-[24px] bg-rose-500 hover:bg-rose-600 text-white font-extrabold text-sm shadow-lg shadow-rose-500/25 transition flex items-center justify-center gap-2.5';
        primaryIcon.textContent = '⏹';
        primaryLabel.textContent = 'Yayını durdur';
        viewerSimBar.classList.remove('hidden');
      } else if (s === 'watching') {
        pill.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400';
        dot.className = 'w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse';
        text.textContent = 'İzleniyor';
        serverDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-500';
        serverText.textContent = 'Ubuntu: P2P Aktif';
        document.getElementById('viewerCountText').textContent = `${state.viewerCount} İzleyici`;

        const thermalEl = document.getElementById('thermalBadge');
        const metricsEl = document.getElementById('liveStreamMetrics');
        if (state.thermalWarning) {
          thermalEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-lg bg-amber-500/25 text-amber-300';
          thermalEl.textContent = '🌡️ Isınma: Çözünürlük 480p’ye düşürüldü';
          metricsEl.textContent = '480p • 10 FPS • 520 Kbps';
        } else {
          thermalEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-lg bg-emerald-500/20 text-emerald-300';
          thermalEl.textContent = '🌡️ Sıcaklık Normal (36°C)';
          metricsEl.textContent = '720p • 10 FPS • 1.2 Mbps';
        }

        primaryBtn.className = 'w-full py-4 rounded-[24px] bg-rose-500 hover:bg-rose-600 text-white font-extrabold text-sm shadow-lg shadow-rose-500/25 transition flex items-center justify-center gap-2.5';
        primaryIcon.textContent = '⏹';
        primaryLabel.textContent = 'Yayını durdur';
        viewerSimBar.classList.remove('hidden');
      } else if (s === 'reconnecting') {
        pill.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400';
        dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-500 animate-bounce';
        text.textContent = 'Yeniden bağlanıyor';
        serverDot.className = 'w-1.5 h-1.5 rounded-full bg-rose-500';
        serverText.textContent = 'Ubuntu: Bağlantı Koptu';
        primaryBtn.className = 'w-full py-4 rounded-[24px] bg-rose-500 hover:bg-rose-600 text-white font-extrabold text-sm shadow-lg shadow-rose-500/25 transition flex items-center justify-center gap-2.5';
        primaryIcon.textContent = '⏹';
        primaryLabel.textContent = 'Yayını durdur';
        viewerSimBar.classList.add('hidden');
      }
    }


    // =========================================================================
    // KALİTE, BAĞLANTI TİPİ, SD/HD & FPS MATRİSİ
    // =========================================================================
    function setConnectionProfile(profile) {
      state.connectionProfile = profile;
      const normalBtn = document.getElementById('connNormalBtn');
      const slowBtn = document.getElementById('connSlowBtn');
      if (profile === 'normal') {
        normalBtn.className = 'p-3 rounded-[20px] border-2 border-emerald-500 bg-emerald-500/10 text-left transition';
        slowBtn.className = 'p-3 rounded-[20px] border-2 border-transparent bg-slate-100/90 dark:bg-slate-800/70 text-left transition';
      } else {
        slowBtn.className = 'p-3 rounded-[20px] border-2 border-emerald-500 bg-emerald-500/10 text-left transition';
        normalBtn.className = 'p-3 rounded-[20px] border-2 border-transparent bg-slate-100/90 dark:bg-slate-800/70 text-left transition';
      }
    }

    function renderResolutions() {
      const renderGroup = (list, containerId, groupKey) => {
        const container = document.getElementById(containerId);
        container.innerHTML = '';
        list.forEach((item, idx) => {
          const unsupported = item.unsupported === true;
          const row = document.createElement('div');
          row.className = `flex items-center justify-between p-2.5 rounded-[18px] border transition ${
            unsupported
              ? 'opacity-45 bg-slate-100/50 dark:bg-slate-900/40 border-slate-200/50 dark:border-slate-800/50'
              : item.enabled
                ? 'bg-slate-100/90 dark:bg-slate-900/90 border-emerald-500/30'
                : 'bg-slate-100/40 dark:bg-slate-900/40 border-transparent'
          }`;

          row.innerHTML = `
            <label class="flex items-center gap-2.5 cursor-pointer select-none">
              <input type="checkbox" ${item.enabled && !unsupported ? 'checked' : ''} ${unsupported ? 'disabled' : ''}
                onchange="toggleResolution('${groupKey}', ${idx})"
                class="w-4 h-4 rounded accent-emerald-500" />
              <div>
                <div class="text-xs font-bold">${item.label}</div>
                <div class="text-[10px] text-slate-400">${unsupported ? 'Bu kamera desteklemiyor' : `Max ${item.maxFps} FPS`}</div>
              </div>
            </label>
            <div class="flex items-center gap-1.5">
              <button type="button" ${unsupported ? 'disabled' : ''} onclick="stepFps('${groupKey}', ${idx}, -1)"
                class="w-7 h-7 rounded-xl bg-white dark:bg-slate-800 text-xs font-bold shadow-sm hover:bg-emerald-500/20">−</button>
              <span class="font-mono text-xs font-bold w-12 text-center">${item.fps} FPS</span>
              <button type="button" ${unsupported ? 'disabled' : ''} onclick="stepFps('${groupKey}', ${idx}, 1)"
                class="w-7 h-7 rounded-xl bg-white dark:bg-slate-800 text-xs font-bold shadow-sm hover:bg-emerald-500/20">+</button>
            </div>
          `;
          container.appendChild(row);
        });
      };

      renderGroup(state.sdResolutions, 'sdResolutionList', 'sd');
      renderGroup(state.hdResolutions, 'hdResolutionList', 'hd');

      const activeSd = state.sdResolutions.filter(r => r.enabled).map(r => r.id).reverse();
      const activeHd = state.hdResolutions
        .filter(r => r.enabled && !r.unsupported)
        .map(r => r.id)
        .reverse();

      document.getElementById('sdFallbackPreview').textContent = activeSd.length ? activeSd.join(' → ') : 'Seçili yok';
      document.getElementById('hdFallbackPreview').textContent = activeHd.length ? activeHd.join(' → ') : 'Seçili yok';
    }

    function toggleResolution(groupKey, idx) {
      const list = groupKey === 'sd' ? state.sdResolutions : state.hdResolutions;
      const enabledCount = list.filter(i => i.enabled).length;
      if (list[idx].enabled && enabledCount === 1) {
        showToast('Her grupta en az bir çözünürlük seçili kalmalıdır.');
        renderResolutions();
        return;
      }
      list[idx].enabled = !list[idx].enabled;
      renderResolutions();
    }

    function stepFps(groupKey, idx, delta) {
      const list = groupKey === 'sd' ? state.sdResolutions : state.hdResolutions;
      const item = list[idx];
      const next = item.fps + delta;
      if (next < 1) return;
      if (next > item.maxFps) {
        showToast(`${item.label} için donanım sınırı ${item.maxFps} FPS.`);
        return;
      }
      item.fps = next;
      renderResolutions();
    }

    // =========================================================================
    // GÖRÜNÜM (ARKA PLAN & PANEL SAYDAMLIĞI)
    // =========================================================================
    function updateAppearanceSliders() {
      const bgVal = document.getElementById('bgOpacitySlider').value;
      const panelVal = document.getElementById('panelAlphaSlider').value;
      document.getElementById('bgOpacityVal').textContent = `${bgVal}%`;
      document.getElementById('panelAlphaVal').textContent = `${panelVal}%`;

      document.getElementById('customWallpaperLayer').style.opacity = (bgVal / 100).toFixed(2);
      document.querySelectorAll('.glass-panel').forEach(p => {
        p.style.setProperty('--panel-alpha', panelVal / 100);
      });
    }

    function setPresetWallpaper(url) {
      const layer = document.getElementById('customWallpaperLayer');
      layer.style.backgroundImage = url ? `url('${url}')` : 'none';
      if (url && document.getElementById('bgOpacitySlider').value === '0') {
        document.getElementById('bgOpacitySlider').value = 25;
      }
      updateAppearanceSliders();
    }


    // =========================================================================
    // İZİNLER LİSTESİ & SİSTEM İZİN İSTEMİ
    // =========================================================================
    function renderPermissions() {
      const container = document.getElementById('permissionsList');
      container.innerHTML = '';
      let hasMissing = false;

      state.permissions.forEach((perm, idx) => {
        if (!perm.granted) hasMissing = true;
        const row = document.createElement('button');
        row.type = 'button';
        row.onclick = () => openPermissionPrompt(idx);
        row.className = 'w-full py-2.5 flex items-center justify-between gap-2 text-left hover:opacity-85 transition';
        row.innerHTML = `
          <div class="min-w-0">
            <div class="text-xs font-bold text-slate-800 dark:text-slate-100">${perm.name}</div>
            <div class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${perm.desc}</div>
          </div>
          <span class="shrink-0 text-[10px] font-bold px-2.5 py-1 rounded-full ${
            perm.granted
              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
              : 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
          }">
            ${perm.granted ? 'Verildi' : 'İzin eksik'}
          </span>
        `;
        container.appendChild(row);
      });

      const alertPill = document.getElementById('permAlertPill');
      if (hasMissing) {
        alertPill.classList.remove('hidden');
        alertPill.classList.add('inline-flex');
      } else {
        alertPill.classList.add('hidden');
        alertPill.classList.remove('inline-flex');
      }
    }



    // =========================================================================
    // GÜNCELLEME AKIŞI (GitHub Releases) & LOG PAYLAŞIMI
    // =========================================================================



    // =========================================================================
    // ORTAK MODAL & TOAST YARDIMCILARI
    // =========================================================================
    function openSystemModal(subtitle, title, bodyHtml, actionsHtml) {
      document.getElementById('modalSubtitle').textContent = subtitle;
      document.getElementById('modalTitle').textContent = title;
      document.getElementById('modalBody').innerHTML = bodyHtml;
      document.getElementById('modalActions').innerHTML = actionsHtml;
      document.getElementById('systemModalBackdrop').classList.remove('hidden');
    }

    function closeSystemModal() {
      document.getElementById('systemModalBackdrop').classList.add('hidden');
    }

    let toastTimeout;
    function showToast(msg) {
      const el = document.getElementById('toastBanner');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(toastTimeout);
      toastTimeout = setTimeout(() => el.classList.add('hidden'), 2600);
    }

    // =========================================================================
    // DIŞ SİMÜLATÖR KONTROLCÜSÜ (TÜM SPEC DURUMLARINI ANINDA GÖSTERİR)
    // =========================================================================

    function renderAll() {
      renderBroadcastUI();
      renderResolutions();
      renderPermissions();
      updateAppearanceSliders();
    }

    // Başlangıç yüklemesi
    window.addEventListener('DOMContentLoaded', () => {
      renderAll();
    });
