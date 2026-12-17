'use strict';

const root = location.pathname;
const get = id => document.getElementById(id);
const login = get('login');
const dashboard = get('dashboard');
const notice = get('notice');
const logout = get('logout');
const number = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('tr-TR', { dateStyle: 'short', timeStyle: 'medium' });
let signedIn = false;
let refreshing = false;
let currentLogUrl;
let sessionGeneration = 0;
let logRequest = 0;
const cards = new Map();
const watcherCards = new Map();
const resolutions = [144, 240, 360, 480, 720, 1080, 1440, 2160];
const fpsLimits = [15, 15, 24, 30, 30, 30, 15, 5];

async function request(path, body) {
    const response = await fetch(root + path, body === undefined ? { cache: 'no-store' } : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store'
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Ubuntu yanıt vermedi.'), { status: response.status });
    return data;
}

function node(tag, content) {
    const element = document.createElement(tag);
    if (content !== undefined) element.textContent = content;
    return element;
}

function select(label, options) {
    const input = node('select');
    for (const [value, name] of options) {
        const option = node('option', name);
        option.value = value;
        input.append(option);
    }
    const field = node('label', label);
    field.append(input);
    return { field, input };
}

function createControls(deviceId) {
    const section = node('section');
    section.className = 'publisher-settings';
    const heading = node('div');
    heading.className = 'section-heading';
    const toggle = node('button');
    toggle.type = 'button';
    heading.append(node('h3', 'Yayın ayarları'), toggle);
    const stateText = node('p');
    const power = node('button');
    power.type = 'button';
    power.textContent = 'Pil Tasarrufu Modu';
    power.setAttribute('aria-pressed', 'false');
    power.className = 'battery-saver';
    const form = node('form');
    form.className = 'publisher-form';
    const fields = node('fieldset');
    const camera = select('Kamera', [['back', 'Arka kamera'], ['front', 'Ön kamera']]);
    const profile = select('Bağlantı tipi', [['normal', 'Normal bağlantı'], ['slow', 'Yavaş bağlantı']]);
    const mic = select('Ortam mikrofonu', [['off', 'Kapalı'], ['on', 'Açık']]);
    const basics = node('div');
    basics.className = 'publisher-options';
    basics.append(camera.field, profile.field, mic.field);
    const groups = node('div');
    groups.className = 'publisher-options';
    const rows = [];
    for (const [title, start, end] of [['SD', 0, 4], ['HD', 4, 8]]) {
        const group = node('fieldset');
        group.className = 'quality-group';
        group.append(node('legend', title));
        for (let i = start; i < end; i++) {
            const height = resolutions[i];
            const label = node('label');
            const enabled = node('input');
            enabled.type = 'checkbox';
            label.append(enabled, node('span', height + 'p'));
            const fps = node('input');
            fps.type = 'number';
            fps.min = 1;
            fps.max = fpsLimits[i];
            fps.required = true;
            fps.setAttribute('aria-label', height + 'p FPS');
            const row = node('div');
            row.className = 'quality-row';
            row.append(label, fps, node('span', 'FPS'));
            group.append(row);
            rows.push({ row, enabled, fps, height });
        }
        groups.append(group);
    }
    const save = node('button', 'Ayarları uygula');
    save.type = 'submit';
    fields.append(basics, groups, save);
    form.append(fields);
    const feedback = node('p');
    feedback.setAttribute('role', 'status');
    section.append(heading, stateText, power, form, feedback);
    let state;
    let available = false;
    let dirty = false;
    let busy = false;

    function setLimits() {
        if (!state) return;
        for (const { row, enabled, fps, height } of rows) {
            const supported = height <= state[camera.input.value];
            row.classList.toggle('unavailable', !supported);
            enabled.disabled = !supported;
            fps.disabled = !supported || !enabled.checked;
        }
    }

    function sync(next, online) {
        available = online && Boolean(next);
        if (!busy || !available) state = next;
        toggle.hidden = form.hidden = !available;
        power.hidden = !available;
        if (!available) {
            stateText.textContent = online ? 'Uzaktan kontrol için Vision’ı güncelle.' : 'Vision bağlanınca yayın ayarları kullanılabilir.';
            return;
        }
        toggle.disabled = fields.disabled = busy;
        const saving = state.config.batterySaver;
        power.disabled = busy || typeof saving !== 'boolean';
        power.setAttribute('aria-pressed', saving === true);
        power.textContent = typeof saving === 'boolean' ? 'Pil Tasarrufu Modu · ' + (saving ? 'Açık' : 'Kapalı')
            : 'Pil Tasarrufu Modu · Vision güncellemesi gerekli';
        toggle.textContent = state.publishing ? 'Yayını duraklat' : 'Yayına izin ver';
        stateText.textContent = state.publishing ? 'Vision izleyici bağlandığında kamerayı açar.' : 'Yayın duraklatıldı. Vision Ubuntu’ya bağlı.';
        camera.input.options[0].disabled = state.back === 0;
        camera.input.options[1].disabled = state.front === 0;
        mic.input.options[1].disabled = !state.micAvailable;
        if (!dirty && !busy) {
            const config = state.config;
            camera.input.value = config.camera;
            profile.input.value = config.profile;
            mic.input.value = config.mic ? 'on' : 'off';
            rows.forEach(({ enabled, fps }, i) => {
                enabled.checked = config.levels[i].enabled;
                fps.value = config.levels[i].fps;
            });
        }
        setLimits();
    }

    async function send(command) {
        if (busy || !available) return;
        busy = true;
        sync(state, available);
        feedback.textContent = 'Vision yanıtı bekleniyor…';
        try {
            const result = await request('/control', { deviceId, ...command });
            state = result.control;
            if (command.config) dirty = false;
            feedback.textContent = command.config ? 'Vision ayarları uygulandı.'
                : typeof command.batterySaver === 'boolean' ? (state.config.batterySaver ? 'Pil Tasarrufu Modu açıldı.' : 'Pil Tasarrufu Modu kapatıldı.')
                : state.publishing ? 'Yayına izin verildi.' : 'Yayın duraklatıldı.';
        } catch (error) {
            feedback.textContent = error.message;
        } finally {
            busy = false;
            sync(state, available);
            refresh();
        }
    }

    form.addEventListener('input', () => { dirty = true; setLimits(); });
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!state) return;
        if (!rows.some(({ enabled }) => !enabled.disabled && enabled.checked)) {
            feedback.textContent = 'Bu kameranın desteklediği en az bir çözünürlüğü seç.';
            return;
        }
        send({ config: { camera: camera.input.value, mic: mic.input.value === 'on',
            profile: profile.input.value, levels: rows.map(({ enabled, fps }) => ({
                enabled: enabled.checked, fps: Number(fps.value)
            })) } });
    });
    toggle.addEventListener('click', () => send({ publishing: !state.publishing }));
    power.addEventListener('click', () => send({ batterySaver: !state.config.batterySaver }));
    return { section, sync };
}

function setSession(active) {
    signedIn = active;
    login.hidden = active;
    dashboard.hidden = !active;
    logout.hidden = !active;
    if (!active) {
        sessionGeneration++;
        logRequest++;
        cards.clear();
        watcherCards.clear();
        get('devices').replaceChildren();
        get('watchers').replaceChildren();
        get('watcher-panel').hidden = true;
        get('log-panel').hidden = true;
        get('log').textContent = '';
        if (currentLogUrl) URL.revokeObjectURL(currentLogUrl);
        currentLogUrl = undefined;
        get('download').removeAttribute('href');
        get('download').hidden = true;
    }
}

function createCard(device) {
    const card = node('article');
    const heading = node('div');
    heading.className = 'device-heading';
    const title = node('h2');
    const button = node('button', 'Log al');
    button.type = 'button';
    button.addEventListener('click', () => readLog(device.id, title.textContent, button));
    heading.append(title, button);
    const status = node('p');
    const stats = node('dl');
    const values = ['Vision RAM · PSS', 'Telefon RAM kullanımı', 'Native ayırıcı', 'İzleyici', 'Oturum zirvesi · PSS'].map(label => {
        const field = node('div');
        const value = node('dd', '—');
        field.append(node('dt', label), value);
        stats.append(field);
        return value;
    });
    const meter = node('meter');
    meter.max = 100;
    meter.setAttribute('aria-label', 'Telefon RAM kullanımı');
    const timestamp = node('p');
    const controls = createControls(device.id);
    const automation = createAutomationCard(device.id, 'vision');
    card.append(heading, status, stats, meter, timestamp, controls.section, automation.card);
    return { card, title, status, values, meter, timestamp, controls, automation };
}

function render(devices) {
    const list = get('devices');
    const ids = new Set(devices.map(device => device.id));
    for (const [id, card] of cards) if (!ids.has(id)) { card.card.remove(); cards.delete(id); }
    if (!devices.length) {
        list.replaceChildren(node('p', 'Bu hesaba bağlı bir Vision cihazı bulunamadı.'));
        return;
    }
    if (!cards.size) list.replaceChildren();
    for (const device of devices) {
        let card = cards.get(device.id);
        if (!card) {
            card = createCard(device);
            cards.set(device.id, card);
            list.append(card.card);
        }
        card.title.textContent = device.name;
        const sample = device.memory;
        const fresh = device.online && sample && Date.now() - sample.at < 15000;
        card.status.textContent = !device.online ? 'Çevrimdışı'
            : !device.supported ? 'Canlı RAM için Vision güncellemesi gerekli'
            : !fresh ? 'Güncel ölçüm bekleniyor'
            : sample.lowMemory ? 'Android düşük bellek bildiriyor' : 'Çevrimiçi';
        card.status.dataset.pressure = String(Boolean(fresh && sample.lowMemory));
        const used = sample ? 100 * (sample.totalKiB - sample.availableKiB) / sample.totalKiB : 0;
        card.values[0].textContent = sample ? number.format(sample.visionKiB / 1024) + ' MiB' : '—';
        card.values[1].textContent = sample ? '%' + number.format(used) + ' / ' + number.format(sample.totalKiB / 1048576) + ' GiB' : '—';
        card.values[2].textContent = sample ? number.format(sample.nativeKiB / 1024) + ' MiB' : '—';
        card.values[3].textContent = sample ? sample.viewers : '—';
        card.values[4].textContent = sample ? number.format(sample.peakKiB / 1024) + ' MiB' : '—';
        card.meter.hidden = !sample;
        card.meter.value = used;
        card.timestamp.textContent = sample ? (fresh ? 'Ölçüm ' : 'Son kayıt ') + date.format(sample.at) : '';
        card.controls.sync(device.control, device.online);
        card.automation.sync({ ...device.automation, online: device.online });
    }
}

function createAutomationCard(id, role) {
    const vision = role === 'vision';
    const product = vision ? 'Vision' : 'Watcher';
    const card = node(vision ? 'section' : 'article');
    if (vision) card.className = 'publisher-settings';
    const name = node('h3');
    const status = node('p');
    const form = node('form');
    form.className = 'publisher-form';
    function field(key, name, type) {
        const label = node('label', name);
        const input = node('input');
        input.name = key;
        input.type = type;
        if (type === 'number') {
            input.min = 5;
            input.max = 3600;
            input.required = true;
        }
        label.append(input);
        if (type === 'checkbox') label.className = 'watcher-checkbox';
        return label;
    }
    const timings = node('div');
    timings.className = 'publisher-options';
    timings.append(field('visibleSeconds', 'Görünür süre (sn)', 'number'), field('dimSeconds', 'Karartma süresi (sn)', 'number'));
    const save = node('button', product + ' ayarlarını kaydet');
    const message = node('p');
    message.setAttribute('role', 'status');
    form.append(field('reconnect', vision ? 'Ağ geri geldiğinde hemen Ubuntu’ya bağlan' : 'Ağ dönünce yayına otomatik bağlan', 'checkbox'),
        field('screen', 'Zamanlı ekran karartma', 'checkbox'), timings, save, message);
    card.append(name, status, form);
    let dirty = false;
    let busy = false;
    form.addEventListener('input', () => { dirty = true; });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        const inputs = form.elements;
        const settings = { reconnect: inputs.reconnect.checked, screen: inputs.screen.checked,
            visibleSeconds: Number(inputs.visibleSeconds.value), dimSeconds: Number(inputs.dimSeconds.value) };
        save.disabled = busy = true;
        try {
            await request('/' + role + '-settings', { deviceId: id, settings });
            message.textContent = 'Ayarlar Ubuntu’ya kaydedildi.';
            dirty = false;
        } catch (error) {
            message.textContent = error.message;
        } finally {
            save.disabled = busy = false;
            refresh();
        }
    });
    return { card, sync(device) {
        name.textContent = vision ? 'Bağlantı ve ekran' : device.name;
        status.textContent = !device.online ? 'Çevrimdışı · Ayarlar bağlanınca gönderilir.'
            : !device.supported ? 'Ayar eşitleme için ' + product + ' güncellemesi gerekli.'
            : device.applied ? 'Ayarlar telefonda uygulandı.' : 'Ayarlar telefona gönderiliyor.';
        if (dirty || busy) return;
        for (const [key, value] of Object.entries(device.settings)) {
            const input = form.elements.namedItem(key);
            if (!input) continue;
            if (input.type === 'checkbox') input.checked = value;
            else input.value = value;
        }
    } };
}

function renderWatchers(devices) {
    const list = get('watchers');
    get('watcher-panel').hidden = !devices.length;
    const ids = new Set(devices.map(device => device.id));
    for (const [id, card] of watcherCards) if (!ids.has(id)) { card.card.remove(); watcherCards.delete(id); }
    for (const device of devices) {
        if (!watcherCards.has(device.id)) {
            const card = createAutomationCard(device.id, 'watcher');
            watcherCards.set(device.id, card);
            list.append(card.card);
        }
        watcherCards.get(device.id).sync(device);
    }
}

async function refresh() {
    if (refreshing || document.hidden) return;
    refreshing = true;
    const ticket = sessionGeneration;
    try {
        const data = await request('/status');
        if (ticket !== sessionGeneration) return;
        setSession(true);
        notice.textContent = '';
        render(data.devices);
        renderWatchers(data.watchers || []);
    } catch (error) {
        if (ticket !== sessionGeneration) return;
        if (error.status === 401) { setSession(false); notice.textContent = ''; }
        else { if (!signedIn) setSession(false); notice.textContent = 'Ubuntu’ya ulaşılamadı. Yeniden deneniyor.'; }
    } finally { refreshing = false; }
}

async function readLog(deviceId, name, button) {
    const ticket = ++logRequest;
    const log = get('log');
    const status = get('log-status');
    const download = get('download');
    get('log-panel').hidden = false;
    get('log-title').textContent = name + ' · Cihaz logu';
    status.textContent = 'Log alınıyor…';
    log.hidden = true;
    download.hidden = true;
    button.disabled = true;
    try {
        const result = await request('/log', { deviceId });
        if (ticket !== logRequest) return;
        log.textContent = result.log;
        status.textContent = (result.source === 'live' ? 'Cihazdan alındı · ' : 'Sunucudaki son hata raporu · ') + date.format(result.at);
        if (currentLogUrl) URL.revokeObjectURL(currentLogUrl);
        currentLogUrl = URL.createObjectURL(new Blob([result.log], { type: 'text/plain;charset=utf-8' }));
        download.href = currentLogUrl;
        log.hidden = false;
        download.hidden = false;
    } catch (error) {
        if (ticket === logRequest) status.textContent = error.message;
    } finally { button.disabled = false; }
}

login.addEventListener('submit', async event => {
    event.preventDefault();
    const button = login.querySelector('button');
    const data = Object.fromEntries(new FormData(login));
    button.disabled = true;
    login.elements.password.value = '';
    try { await request('/login', data); await refresh(); }
    catch (error) { notice.textContent = error.message; }
    finally { button.disabled = false; }
});
logout.addEventListener('click', async () => {
    try { await request('/logout', {}); setSession(false); }
    catch (error) { notice.textContent = error.message; }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(() => { if (signedIn) refresh(); }, 5000);
refresh();
