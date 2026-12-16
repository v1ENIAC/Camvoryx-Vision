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

function setSession(active) {
    signedIn = active;
    login.hidden = active;
    dashboard.hidden = !active;
    logout.hidden = !active;
    if (!active) {
        sessionGeneration++;
        logRequest++;
        cards.clear();
        get('devices').replaceChildren();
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
    card.append(heading, status, stats, meter, timestamp);
    return { card, title, status, values, meter, timestamp };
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
