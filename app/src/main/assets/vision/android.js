'use strict';

const byId = id => document.getElementById(id);
const field = id => byId(id).value;
const native = (action, data = {}) => window.Android?.command(action, JSON.stringify(data));
const supportedHeights = { back: 0, front: 0 };
const presetMedia = ['wall-0.jpg', 'wall-1.jpg', 'wall-2.jpg', 'user-wallpaper.jpg', ''];
const original = { toggleTheme, selectCamera, toggleMic, toggleResolution, stepFps, setConnectionProfile, renderBroadcastUI };
let currentMetrics = '';
let thermal = 0;
let lastError = '';
let wallpaperReady = false;
let publishPaused = false;

function settings() {
    return {
        camera: state.selectedCamera,
        mic: state.micEnabled,
        profile: state.connectionProfile,
        batterySaver: byId('batterySaver').checked,
        name: field('deviceNameInput').trim(),
        levels: [...state.sdResolutions, ...state.hdResolutions].map(({ enabled, fps }) => ({ enabled, fps }))
    };
}

function saveSettings() { if (state.isAuthenticated) native('save', settings()); }

const automationForm = byId('visionAutomation');
let automationDraft = false;
automationForm.addEventListener('input', () => { automationDraft = true; });
automationForm.addEventListener('submit', event => {
    event.preventDefault();
    const input = automationForm.elements;
    automationDraft = false;
    native('automation', { reconnect: input.reconnect.checked, screen: input.screen.checked,
        visibleSeconds: Number(input.visibleSeconds.value), dimSeconds: Number(input.dimSeconds.value) });
});
byId('wifiSettings').addEventListener('click', () => native('wifiSettings'));

byId('batterySaver').addEventListener('change', event => {
    if (state.isAuthenticated) native('batterySaver', { enabled: event.target.checked });
});

function handleAuthSubmit(event) {
    event.preventDefault();
    const password = field('authPassword');
    if (password.length < 8) { showToast('Şifre en az 8 karakter olmalı.'); return; }
    native('auth', {
        username: field('authUsername').trim(),
        password,
        name: field('registerDeviceName').trim(),
        register: state.authMode === 'register'
    });
    byId('authPassword').value = '';
}

function handleLogout() { native('logout'); }
function toggleBroadcast() {
    if (publishPaused && state.broadcastStatus === 'ready') { native('resume'); return; }
    if (state.broadcastStatus !== 'off') { native('stop'); return; }
    native('start', settings());
}
function openPermissionPrompt(index) { native('permission', { id: state.permissions[index].id }); }
function openLogShareSheet() { native('shareLogs'); }
function handleWallpaperUpload() {}

toggleTheme = () => {
    original.toggleTheme();
    localStorage.setItem('theme', document.documentElement.classList.contains('dark') ? 'dark' : 'light');
};

selectCamera = (camera, persist = true) => {
    if (!supportedHeights[camera] || persist && state.broadcastStatus !== 'off') return;
    for (const level of [...state.sdResolutions, ...state.hdResolutions]) {
        level.unsupported = Number.parseInt(level.id, 10) > supportedHeights[camera];
    }
    original.selectCamera(camera);
    byId('cameraSpecHint').textContent = `Sensör kadrajı • ${supportedHeights[camera]}p’ye kadar`;
    byId('activeLensOverlayLabel').textContent = camera === 'back' ? 'Arka kamera • 1×' : 'Ön kamera • 1×';
    if (persist) saveSettings();
};

toggleMic = () => {
    if (state.broadcastStatus !== 'off') return;
    original.toggleMic();
    saveSettings();
};

setConnectionProfile = profile => {
    original.setConnectionProfile(profile);
    saveSettings();
};

toggleResolution = (group, index) => {
    original.toggleResolution(group, index);
    saveSettings();
};

stepFps = (group, index, delta) => {
    original.stepFps(group, index, delta);
    saveSettings();
};

function restoreSettings(config) {
    byId('batterySaver').checked = config.batterySaver === true;
    const rows = [...state.sdResolutions, ...state.hdResolutions];
    (config.levels || []).slice(0, rows.length).forEach((row, index) => {
        rows[index].enabled = row.enabled === true;
        rows[index].fps = Math.min(rows[index].maxFps, Math.max(1, Number(row.fps) || rows[index].fps));
    });
    original.setConnectionProfile(config.profile === 'slow' ? 'slow' : 'normal');
    state.micEnabled = !config.mic;
    original.toggleMic();
    const camera = config.camera === 'front' || !supportedHeights.back ? 'front' : 'back';
    selectCamera(supportedHeights[camera] ? camera : 'back', false);
}

renderBroadcastUI = () => {
    original.renderBroadcastUI();
    if (publishPaused && state.broadcastStatus === 'ready') {
        byId('broadcastStatusText').textContent = 'Duraklatıldı';
        byId('primaryBroadcastIcon').textContent = '▶';
        byId('primaryBroadcastLabel').textContent = 'Yayına izin ver';
        byId('viewerSimBar').classList.add('hidden');
    }
    const running = state.broadcastStatus !== 'off';
    byId('camBackBtn').disabled = running || !supportedHeights.back;
    byId('camFrontBtn').disabled = running || !supportedHeights.front;
    byId('micToggleBtn').disabled = running;
    byId('backoffTimer').textContent = state.backoffSeconds ? state.backoffSeconds + ' sn' : 'ağ bekleniyor';
    byId('liveStreamMetrics').textContent = currentMetrics || 'Akış kuruluyor';
    byId('thermalBadge').textContent = thermal >= 4 ? 'Sıcaklık nedeniyle kamera beklemede' :
        thermal >= 3 ? 'Sıcaklık koruması etkin' : 'Sıcaklık normal';
};

function paintBattery(data) {
    const label = data.percent == null ? 'Pil —' : `Pil %${data.percent}${data.charging ? ' · Şarjda' : ''}`;
    byId('deviceBattery').textContent = label;
    byId('liveBattery').textContent = label;
}

setPresetWallpaper = file => {
    if (!presetMedia.includes(file)) return;
    localStorage.setItem('wallpaper', file);
    byId('customWallpaperLayer').style.backgroundImage = file ? `url("${file}")` : 'none';
    if (file && byId('bgOpacitySlider').value === '0') byId('bgOpacitySlider').value = 25;
    updateAppearanceSliders();
};

function applySavedAppearance() {
    const theme = localStorage.getItem('theme');
    if (theme === 'light') original.toggleTheme();
    for (const id of ['bgOpacitySlider', 'panelAlphaSlider']) {
        const input = byId(id);
        input.value = localStorage.getItem(id) ?? input.value;
        input.addEventListener('change', () => localStorage.setItem(id, input.value));
    }
    const image = localStorage.getItem('wallpaper') ?? 'wall-0.jpg';
    if (presetMedia.includes(image) && image !== 'user-wallpaper.jpg') setPresetWallpaper(image);
}

function advanceUpdateFlow() {
    if (state.updateStep === 'found') native('downloadUpdate');
    else if (state.updateStep === 'verified') native('installUpdate');
    else native('verifyUpdate');
}

function paintUpdate(data) {
    state.updateStep = data.state;
    const button = byId('updateActionBtn');
    const status = byId('updateStatusTag');
    status.textContent = data.state === 'found' ? 'Yeni sürüm' : 'v' + (state.version ?? '');
    button.disabled = ['checking', 'download'].includes(data.state);
    button.textContent = ({ checking: 'Denetleniyor…', found: 'İndir', download: 'İndiriliyor…', verified: 'Kur' })[data.state] || 'Güncellemeyi denetle';
    byId('downloadProgressWrap').classList.toggle('hidden', data.state !== 'download');
    byId('downloadPhaseLabel').textContent = 'Vision APK indiriliyor…';
    byId('downloadPercentLabel').textContent = String(data.percent || 0) + '%';
    byId('downloadProgressBar').style.width = String(data.percent || 0) + '%';
    byId('updateDescText').textContent = data.text || ({
        checking: 'GitHub Releases kontrol ediliyor.',
        current: 'Daha yeni bir sürüm bulunamadı.',
        found: `Vision ${data.version} indirilmeye hazır.`,
        download: 'İndirme tamamlanınca APK imzası doğrulanacak.',
        verified: 'APK doğrulandı. Kurulum için Kur’a dokun.'
    })[data.state] || 'Güncellemeyi yeniden denetle.';
}

window.camvoryxEvent = (type, data) => {
    switch (type) {
        case 'init':
            state.version = data.version;
            byId('headerVersion').textContent = 'v' + data.version;
            supportedHeights.front = data.front;
            supportedHeights.back = data.back;
            if (!state.permissions.some(permission => permission.id === 'install')) {
                state.permissions.push({ id: 'install', name: 'APK kurulumu', desc: 'GitHub’dan doğrulanmış Vision güncellemesi', granted: false });
            }
            restoreSettings(data.config);
            if (!wallpaperReady && data.wallpaper && localStorage.getItem('wallpaper') === 'user-wallpaper.jpg') {
                setPresetWallpaper('user-wallpaper.jpg');
            }
            wallpaperReady = true;
            byId('updateStatusTag').textContent = 'v' + data.version;
            break;
        case 'account':
            state.isAuthenticated = Boolean(data.username);
            byId('authScreen').classList.toggle('hidden', state.isAuthenticated);
            byId('mainAppShell').classList.toggle('hidden', !state.isAuthenticated);
            byId('loggedInUserLabel').textContent = data.username || '';
            byId('deviceNameInput').value = data.name || '';
            byId('accountDeviceCount').textContent = data.deviceCount ? `${data.deviceCount}/5 Cihaz` : '5 cihaz sınırı';
            if (!state.isAuthenticated) switchTab('broadcast');
            break;
        case 'authBusy': byId('authSubmitBtn').disabled = data.busy; break;
        case 'permissions':
            for (const permission of state.permissions) permission.granted = data[permission.id] === true;
            renderPermissions();
            break;
        case 'state':
            state.broadcastStatus = data.status || 'off';
            publishPaused = data.paused === true;
            state.viewerCount = data.viewers || 0;
            state.backoffSeconds = data.backoff || 0;
            currentMetrics = data.metrics || '';
            thermal = data.thermal || 0;
            renderBroadcastUI();
            if (data.battery) paintBattery(data.battery);
            if (data.error && data.error !== lastError) showToast(data.error);
            lastError = data.error || '';
            break;
        case 'battery': paintBattery(data); break;
        case 'deviceCount': byId('accountDeviceCount').textContent = `${data.count}/5 Cihaz`; break;
        case 'settings': switchTab('settings'); break;
        case 'publishConfig': restoreSettings(data); break;
        case 'automation': {
            if (!automationDraft || !state.isAuthenticated) {
                const input = automationForm.elements;
                input.reconnect.checked = data.reconnect;
                input.screen.checked = data.screen;
                input.visibleSeconds.value = data.visibleSeconds;
                input.dimSeconds.value = data.dimSeconds;
                automationDraft = false;
            }
            break;
        }
        case 'message': showToast(data.text); break;
        case 'update': paintUpdate(data); break;
        case 'wallpaper':
            setPresetWallpaper('user-wallpaper.jpg');
            byId('customWallpaperLayer').style.backgroundImage = `url("user-wallpaper.jpg?t=${Number(data.stamp)}")`;
            showToast('Özel arka plan uygulandı.');
            break;
    }
};

document.addEventListener('DOMContentLoaded', () => {
    applySavedAppearance();
    byId('deviceNameInput').addEventListener('change', saveSettings);
    native('init');
});
