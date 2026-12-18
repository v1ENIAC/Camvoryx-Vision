import { createHash, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { reportMailer, reportQueue } from './reports.mjs';
import { unifiedRoutes } from './unified.mjs';
import { pcReleaseRoutes } from './pc-release.mjs';

const scrypt = promisify(derive);
const dbPath = resolve(process.env.CAMVORYX_DB || 'data/camvoryx.sqlite');
const prefix = (process.env.CAMVORYX_PREFIX || '/camvoryx-api').replace(/\/$/, '');
mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dbPath);
const reportOwner = process.env.CAMVORYX_REPORT_ACCOUNT?.trim().toLowerCase();
const queueReport = reportQueue(db, reportOwner, reportMailer(db));
const settingsTables = { watcher: 'watcher_settings', vision: 'vision_automation' };
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, password BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS lan_account (account TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE, secret TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS device (account TEXT REFERENCES account(id), id TEXT, name TEXT NOT NULL, role TEXT NOT NULL,
    token TEXT UNIQUE, PRIMARY KEY (account,id));
  CREATE TABLE IF NOT EXISTS unified_device (account TEXT NOT NULL, device TEXT NOT NULL, slot TEXT NOT NULL,
    PRIMARY KEY (account, device), FOREIGN KEY (account, device) REFERENCES device(account, id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS diagnostic_sample (account TEXT NOT NULL, device TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (account,device));
  ${Object.values(settingsTables).map(table => `CREATE TABLE IF NOT EXISTS ${table} (account TEXT NOT NULL, device TEXT NOT NULL, version INTEGER NOT NULL,
    payload TEXT NOT NULL, edit TEXT, PRIMARY KEY (account, device),
    FOREIGN KEY (account, device) REFERENCES device(account, id) ON DELETE CASCADE);`).join('\n')}
`);

const accounts = db.prepare('SELECT * FROM account WHERE username=?');
const ensureLanKey = db.prepare('INSERT OR IGNORE INTO lan_account (account,secret) VALUES (?,?)');
const getLanKey = db.prepare('SELECT secret FROM lan_account WHERE account=?');
const authorized = db.prepare('SELECT d.*, a.username FROM device d JOIN account a ON d.account=a.id WHERE d.token=?');
const devices = db.prepare("SELECT d.id,d.name,d.role,COALESCE(u.slot,d.id) AS slot FROM device d LEFT JOIN unified_device u ON u.account=d.account AND u.device=d.id WHERE d.account=? ORDER BY d.name");
const pairDevice = db.prepare('INSERT OR REPLACE INTO unified_device VALUES(?,?,?)');
const automation = Object.fromEntries(Object.entries(settingsTables).map(([role, table]) => [role, {
    read: db.prepare(`SELECT version,payload,edit FROM ${table} WHERE account=? AND device=?`),
    set: db.prepare(`INSERT INTO ${table} VALUES(?,?,1,?,?)
    ON CONFLICT(account,device) DO UPDATE SET version=version+1,payload=excluded.payload,edit=COALESCE(excluded.edit,edit)
    RETURNING version`)
}]));
const put = db.prepare(`INSERT INTO device VALUES(?,?,?,?,?) ON CONFLICT(account,id) DO UPDATE
  SET name=excluded.name, role=excluded.role, token=excluded.token`);
const remove = db.prepare('DELETE FROM device WHERE account=? AND id=? AND token=?');
const byDevice = new Map();
const pairs = new Map();
const authAttempts = new Map();
const diagnosticsSessions = new Map();
const diagnosticsPath = prefix + '/diagnostics';
const panelFiles = new Map([
    [diagnosticsPath, ['text/html; charset=utf-8', 'diagnostics.html']],
    [diagnosticsPath + '.css', ['text/css; charset=utf-8', 'diagnostics.css']],
    [diagnosticsPath + '.js', ['text/javascript; charset=utf-8', 'diagnostics.js']]
].map(([path, [type, name]]) => [path, { type, content: readFileSync(new URL('panel/' + name, import.meta.url)) }]));
const savedReport = reportOwner && db.prepare(
    'SELECT queued, body FROM report_outbox WHERE account=? AND device=? ORDER BY queued DESC LIMIT 1');
const storedSample = db.prepare('SELECT payload FROM diagnostic_sample WHERE account=? AND device=?');
const saveSample = db.prepare(`INSERT INTO diagnostic_sample VALUES (?,?,?)
    ON CONFLICT(account,device) DO UPDATE SET payload=excluded.payload`);
let pendingAuthentication = 0;
const digest = value => createHash('sha256').update(value).digest('hex');
const deviceKey = (account, id) => account + '/' + id;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/;

function response(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
}

async function requestBody(req, limit = 4096) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new Error('JSON bekleniyor.');
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
        length += chunk.length;
        if (length > limit) throw new Error('İstek çok büyük.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function auth(req) {
    const token = bearer.exec(req.headers.authorization || '')?.[1];
    return token ? authorized.get(digest(token)) : undefined;
}

function attemptAllowed(req, username) {
    const key = req.socket.remoteAddress + ':' + username;
    const now = Date.now();
    if (authAttempts.size > 4000) return false;
    const entry = authAttempts.get(key) || { expiry: now + 60_000, count: 0 };
    if (entry.expiry < now) { entry.expiry = now + 60_000; entry.count = 0; }
    authAttempts.set(key, entry);
    return ++entry.count <= 12;
}

async function passwordKey(password, salt) {
    pendingAuthentication++;
    try { return await scrypt(password, salt, 32); }
    finally { pendingAuthentication--; }
}

async function signIn(req, res, create) {
    const data = await requestBody(req);
    const username = typeof data.username === 'string' ? data.username.trim().toLowerCase() : '';
    const password = data.password;
    const id = typeof data.deviceId === 'string' ? data.deviceId : '';
    const role = data.role;
    const name = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : '';
    const unified = role === 'unified';
    const watcherId = typeof data.watcherId === 'string' ? data.watcherId : '';
    if (!/^[a-z0-9_.-]{3,32}$/.test(username) || typeof password !== 'string' || password.length < 8 ||
        password.length > 128 || !uuid.test(id) || !['vision', 'watcher', 'unified'].includes(role) || !name ||
        unified && (!uuid.test(watcherId) || watcherId === id)) {
        return response(res, 400, { error: 'Kullanıcı adı 3–32 karakter, şifre 8–128 karakter olmalı.' });
    }
    if (!attemptAllowed(req, username)) return response(res, 429, { error: 'Çok fazla deneme. Biraz sonra tekrar deneyin.' });
    let account = accounts.get(username);
    const salt = account?.salt || randomBytes(16);
    if (pendingAuthentication >= 8) return response(res, 429, { error: 'Sunucu yoğun. Biraz sonra tekrar deneyin.' });
    const key = await passwordKey(password, salt);
    if (create) {
        if (accounts.get(username)) return response(res, 409, { error: 'Bu kullanıcı adı kullanımda.' });
        account = { id: randomUUID() };
        db.prepare('INSERT INTO account VALUES(?,?,?,?)').run(account.id, username, salt, key);
    } else if (!account || !timingSafeEqual(Buffer.from(account.password), key)) {
        return response(res, 401, { error: 'Kullanıcı adı veya şifre hatalı.' });
    }
    const registered = devices.all(account.id);
    const existing = registered.filter(device => device.id === id || unified && device.id === watcherId);
    const slots = new Set(registered.map(device => device.slot));
    if (slots.size >= 5 && !existing.length) {
        return response(res, 409, { error: 'Bu hesapta 5 cihaz sınırına ulaşıldı.' });
    }
    const token = randomBytes(32).toString('base64url');
    if (unified) {
        if (existing.some(device => device.id === id ? device.role !== 'vision' : device.role !== 'watcher')) {
            return response(res, 409, { error: 'Cihaz rolleri uyuşmuyor.' });
        }
        const watcherToken = randomBytes(32).toString('base64url');
        db.exec('BEGIN IMMEDIATE');
        try {
            put.run(account.id, id, name, 'vision', digest(token));
            put.run(account.id, watcherId, name, 'watcher', digest(watcherToken));
            pairDevice.run(account.id, id, id);
            pairDevice.run(account.id, watcherId, id);
            db.exec('COMMIT');
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
        for (const device of [id, watcherId]) byDevice.get(deviceKey(account.id, device))?.terminate();
        presence(account.id);
        return response(res, create ? 201 : 200, { username, name, token, watcherToken, deviceId: id, deviceCount: deviceCount(account.id) });
    }
    put.run(account.id, id, name, role, digest(token));
    byDevice.get(deviceKey(account.id, id))?.terminate();
    presence(account.id);
    response(res, create ? 201 : 200, { username, name, token, deviceId: id, deviceCount: deviceCount(account.id) });
}

function deviceCount(account) {
    return new Set(devices.all(account).map(device => device.slot)).size;
}

function diagnosticsToken(req) {
    return /(?:^|;\s*)camvoryx_diagnostics=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
}

function diagnosticsCookie(res, token, age) {
    res.setHeader('Set-Cookie', 'camvoryx_diagnostics=' + token + '; Path=' + diagnosticsPath
        + '; Max-Age=' + age + '; HttpOnly; Secure; SameSite=Strict');
}

async function diagnosticsLogin(req, res) {
    if (!reportOwner) return response(res, 503, { error: 'Tanılama hesabı yapılandırılmamış.' });
    const input = await requestBody(req);
    const username = typeof input?.username === 'string' ? input.username.trim().toLowerCase() : '';
    const password = input?.password;
    if (username !== reportOwner || typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return response(res, 401, { error: 'Tanılama hesabı veya şifre hatalı.' });
    }
    if (!attemptAllowed(req, username) || pendingAuthentication >= 8) {
        return response(res, 429, { error: 'Çok fazla deneme. Biraz sonra tekrar deneyin.' });
    }
    const record = accounts.get(username);
    const key = await passwordKey(password, record?.salt || randomBytes(16));
    if (!record || !timingSafeEqual(Buffer.from(record.password), key)) {
        return response(res, 401, { error: 'Tanılama hesabı veya şifre hatalı.' });
    }
    diagnosticsSessions.delete(diagnosticsToken(req));
    if (diagnosticsSessions.size >= 12) diagnosticsSessions.delete(diagnosticsSessions.keys().next().value);
    const token = randomBytes(32).toString('base64url');
    diagnosticsSessions.set(token, { account: record.id, expires: Date.now() + 3600_000 });
    diagnosticsCookie(res, token, 3600);
    response(res, 200, { ok: true });
}

function diagnosticsStatus(account) {
    return devices.all(account).filter(device => device.role === 'vision').map(device => {
        const socket = byDevice.get(deviceKey(account, device.id));
        const now = Date.now();
        if (socket?.supportsDiagnostics && socket.visionOnline && now - (socket.lastMemoryRequest || 0) >= 4500) {
            socket.lastMemoryRequest = now;
            send(socket, { type: 'diagnostics-memory' });
        }
        return { id: device.id, name: device.name, online: socket?.visionOnline === true,
            supported: socket?.supportsDiagnostics === true,
            control: socket?.controlState ?? null,
            automation: automationStatus('vision', account, device.id, socket),
            memory: socket?.memorySample || JSON.parse(storedSample.get(account, device.id)?.payload || 'null') };
    });
}

const automationDefaults = Object.freeze({ reconnect: true, screen: false, visibleSeconds: 120, dimSeconds: 60 });

function normalizeAutomation(input) {
    if (typeof input?.reconnect !== 'boolean' || typeof input.screen !== 'boolean') return null;
    const valid = seconds => Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600;
    if (!valid(input.visibleSeconds) || !valid(input.dimSeconds)) return null;
    return { reconnect: input.reconnect, screen: input.screen, visibleSeconds: input.visibleSeconds, dimSeconds: input.dimSeconds };
}

function automationState(role, account, id) {
    const row = automation[role].read.get(account, id);
    return row ? { version: row.version, settings: JSON.parse(row.payload) } : { version: 0, settings: automationDefaults };
}

function automationStatus(role, account, id, socket) {
    const state = automationState(role, account, id);
    return { supported: socket?.automationSupported === true, applied: socket?.automationVersion === state.version, ...state };
}

function watcherStatus(account) {
    return devices.all(account).filter(device => device.role === 'watcher').map(device => {
        const socket = byDevice.get(deviceKey(account, device.id));
        return { id: device.id, name: device.name, online: socket?.readyState === WebSocket.OPEN,
            ...automationStatus('watcher', account, device.id, socket) };
    });
}

async function diagnosticsAutomation(req, res, account, role) {
    const input = await requestBody(req);
    const id = input?.deviceId;
    if (typeof id !== 'string' || !uuid.test(id) || !devices.all(account).some(device => device.id === id && device.role === role)) {
        return response(res, 404, { error: 'Cihaz bulunamadı.' });
    }
    const settings = normalizeAutomation(input.settings);
    if (!settings) return response(res, 400, { error: 'Süreleri 5–3600 saniye aralığında gir.' });
    const { version } = automation[role].set.get(account, id, JSON.stringify(settings), null);
    const socket = byDevice.get(deviceKey(account, id));
    if (socket?.automationSupported) send(socket, { type: role + '-settings', version, settings });
    return response(res, 200, { version, settings });
}

async function diagnosticsLog(req, res, account) {
    const input = await requestBody(req);
    const id = input?.deviceId;
    if (typeof id !== 'string' || !uuid.test(id) || !devices.all(account).some(device => device.id === id && device.role === 'vision')) {
        return response(res, 404, { error: 'Yayıncı bulunamadı.' });
    }
    const socket = byDevice.get(deviceKey(account, id));
    if (socket?.visionOnline && socket.supportsDiagnostics) {
        if (socket.pendingDiagnosticLog) return response(res, 429, { error: 'Önceki log isteği işleniyor.' });
        const live = await new Promise(resolve => {
            const requestId = randomUUID();
            const timer = setTimeout(() => {
                socket.pendingDiagnosticLog = null;
                resolve(null);
            }, 6500);
            socket.pendingDiagnosticLog = { id: requestId, complete: value => {
                clearTimeout(timer);
                socket.pendingDiagnosticLog = null;
                resolve(value);
            } };
            send(socket, { type: 'diagnostics-log', id: requestId });
        });
        if (live) return response(res, 200, { log: live, at: Date.now(), source: 'live' });
    }
    const stored = savedReport?.get(account, id);
    if (stored) return response(res, 200, { log: JSON.parse(stored.body).log, at: stored.queued, source: 'report' });
    response(res, 404, { error: 'Bu cihazdan alınabilecek bir log bulunamadı.' });
}

const fpsLimits = [15, 15, 24, 30, 30, 30, 15, 5];

function publisherConfig(input) {
    if (!input || !['front', 'back'].includes(input.camera) || typeof input.mic !== 'boolean'
        || !['normal', 'slow'].includes(input.profile) || !Array.isArray(input.levels)
        || input.levels.length !== fpsLimits.length) return null;
    if (!input.levels.every((level, i) => typeof level?.enabled === 'boolean'
        && Number.isInteger(level.fps) && level.fps >= 1 && level.fps <= fpsLimits[i])) return null;
    return { camera: input.camera, mic: input.mic, profile: input.profile,
        levels: input.levels.map(({ enabled, fps }) => ({ enabled, fps })) };
}

async function diagnosticsControl(req, res, account) {
    const input = await requestBody(req);
    const id = input?.deviceId;
    if (typeof id !== 'string' || !uuid.test(id)
        || !devices.all(account).some(device => device.id === id && device.role === 'vision')) {
        return response(res, 404, { error: 'Yayıncı bulunamadı.' });
    }
    const socket = byDevice.get(deviceKey(account, id));
    if (!socket?.visionOnline || !socket.controlState) {
        return response(res, 409, { error: 'Vision çevrimdışı veya uzaktan kontrol için güncelleme gerekiyor.' });
    }
    const config = publisherConfig(input.config);
    const hasPublishing = typeof input.publishing === 'boolean';
    const hasBatterySaver = typeof input.batterySaver === 'boolean';
    if ([hasPublishing, hasBatterySaver, Boolean(config)].filter(Boolean).length !== 1
        || config && !config.levels.some(level => level.enabled)) {
        return response(res, 400, { error: 'Yayın ayarlarını ve seçili çözünürlükleri kontrol et.' });
    }
    if (hasBatterySaver && typeof socket.controlState.config.batterySaver !== 'boolean') {
        return response(res, 409, { error: 'Pil Tasarrufu Modu için Vision’ı güncelle.' });
    }
    const command = config ? { config } : hasBatterySaver ? { batterySaver: input.batterySaver } : { publishing: input.publishing };
    if (socket.pendingControl) return response(res, 429, { error: 'Önceki yayın komutu işleniyor.' });
    const result = await new Promise(resolve => {
        const id = randomUUID();
        const timer = setTimeout(() => socket.pendingControl?.complete(null), 6500);
        socket.pendingControl = { id, complete: value => {
            clearTimeout(timer);
            socket.pendingControl = null;
            resolve(value);
        } };
        send(socket, { type: 'diagnostics-control', id, ...command });
    });
    if (!result) return response(res, 504, { error: 'Vision komutu doğrulamadı. Cihaz durumunu yeniden kontrol et.' });
    if (result.error) return response(res, 409, { error: result.error });
    if (hasBatterySaver && result.state.config.batterySaver !== input.batterySaver) {
        return response(res, 409, { error: 'Vision pil tasarrufu değişikliğini doğrulamadı.' });
    }
    return response(res, 200, { control: result.state });
}

function send(socket, message) {
    if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 262144) socket.send(JSON.stringify(message));
}

function list(account) {
    return devices.all(account).filter(device => device.role === 'vision').map(device => {
        const socket = byDevice.get(deviceKey(account, device.id));
        return { id: device.id, name: device.name, role: device.role, ready: socket?.ready === true, battery: socket?.battery ?? null };
    });
}

function presence(account) {
    const message = { type: 'devices', devices: list(account) };
    for (const socket of byDevice.values()) {
        if (socket.device.account !== account) continue;
        if (socket.device.role === 'watcher') send(socket, message);
        else send(socket, { type: 'deviceCount', count: deviceCount(account) });
    }
}

function end(id, reason = 'closed') {
    const pair = pairs.get(id);
    if (!pair) return;
    pairs.delete(id);
    send(pair.vision, { type: 'end', id, reason });
    send(pair.watcher, { type: 'end', id, reason });
}

function handleMessage(socket, msg) {
    const { account, role } = socket.device;
    const settingsType = role + '-settings';
    if (msg.type === settingsType && (role === 'watcher' || socket.visionOnline)) {
        socket.automationSupported = true;
        if (msg.settings === undefined) return send(socket, { type: settingsType, ...automationState(role, account, socket.device.id) });
        const settings = normalizeAutomation(msg.settings);
        if (!settings || typeof msg.edit !== 'string' || !uuid.test(msg.edit)) return;
        if (automation[role].read.get(account, socket.device.id)?.edit === msg.edit) {
            return send(socket, { type: settingsType, ...automationState(role, account, socket.device.id), edit: msg.edit });
        }
        const { version } = automation[role].set.get(account, socket.device.id, JSON.stringify(settings), msg.edit);
        return send(socket, { type: settingsType, version, settings, edit: msg.edit });
    }
    if (msg.type === settingsType + '-applied' && socket.automationSupported) {
        if (msg.version === automationState(role, account, socket.device.id).version) socket.automationVersion = msg.version;
        return;
    }
    if (role === 'vision' && msg.type === 'ready') {
        socket.visionOnline = true;
        socket.supportsControl = msg.control === true;
        socket.ready = !socket.supportsControl || msg.publishing !== false;
        socket.supportsDiagnostics = msg.diagnostics === true;
        if (typeof msg.name === 'string' && msg.name.trim()) {
            db.prepare('UPDATE device SET name=? WHERE account=? AND id=?').run(msg.name.trim().slice(0, 60), account, socket.device.id);
        }
        presence(account);
        return send(socket, { type: 'ready' });
    }
    if (role === 'vision' && msg.type === 'diagnostics-control' && socket.visionOnline && socket.supportsControl) {
        const config = publisherConfig(msg.config);
        const validHeight = value => Number.isSafeInteger(value) && value >= 0 && value <= 16384;
        if (!config || typeof msg.publishing !== 'boolean' || typeof msg.micAvailable !== 'boolean'
            || !validHeight(msg.front) || !validHeight(msg.back)) return;
        if (typeof msg.config.batterySaver === 'boolean') config.batterySaver = msg.config.batterySaver;
        const state = { config, publishing: msg.publishing, micAvailable: msg.micAvailable, front: msg.front, back: msg.back };
        socket.controlState = state;
        if (socket.ready !== state.publishing) {
            socket.ready = state.publishing;
            if (!socket.ready) for (const [id, pair] of pairs) if (pair.vision === socket) end(id);
            presence(account);
        }
        if (socket.pendingControl && msg.id === socket.pendingControl.id) {
            socket.pendingControl.complete({ state, error: typeof msg.error === 'string' ? msg.error.slice(0, 180) : '' });
        }
        return;
    }
    if (role === 'vision' && msg.type === 'diagnostics-memory' && socket.supportsDiagnostics) {
        const { totalKiB, availableKiB, visionKiB, nativeKiB, viewers, lowMemory } = msg;
        const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= 134217728;
        if (!socket.lastMemoryRequest || Date.now() - socket.lastMemoryRequest > 12000) return;
        if (socket.memorySample?.at >= socket.lastMemoryRequest) return;
        if (![totalKiB, availableKiB, visionKiB, nativeKiB].every(valid) || totalKiB === 0 || availableKiB > totalKiB
                || !Number.isInteger(viewers) || viewers < 0 || viewers > 4 || typeof lowMemory !== 'boolean') return;
        const now = Date.now();
        const peakKiB = Math.max(visionKiB, socket.memorySample?.peakKiB || 0);
        socket.memorySample = { totalKiB, availableKiB, visionKiB, nativeKiB, peakKiB, viewers, lowMemory, at: now };
        if (now - (socket.lastMemorySave || 0) >= 15000) {
            saveSample.run(account, socket.device.id, JSON.stringify(socket.memorySample));
            socket.lastMemorySave = now;
        }
        return;
    }
    if (role === 'vision' && msg.type === 'diagnostics-log' && socket.pendingDiagnosticLog && socket.pendingDiagnosticLog.id === msg.id) {
        if (typeof msg.log === 'string' && msg.log.length > 0 && msg.log.length <= 6500) socket.pendingDiagnosticLog.complete(msg.log);
        return;
    }
    if (role === 'vision' && msg.type === 'battery') {
        const { percent, charging } = msg;
        if (!(percent === null || Number.isInteger(percent) && percent >= 0 && percent <= 100) || typeof charging !== 'boolean') return;
        if (socket.battery?.percent === percent && socket.battery?.charging === charging) return;
        socket.battery = { percent, charging };
        presence(account);
        return;
    }
    if (role === 'watcher' && msg.type === 'watch') {
        if (!uuid.test(msg.deviceId) || !['sd', 'hd'].includes(msg.quality)) return;
        const vision = byDevice.get(deviceKey(account, msg.deviceId));
        if (!vision?.ready || vision.device.role !== 'vision') return send(socket, { type: 'unavailable', reason: 'offline' });
        for (const [id, pair] of pairs) if (pair.watcher === socket) end(id);
        const count = [...pairs.values()].filter(pair => pair.vision === vision).length;
        if (count >= 4) return send(socket, { type: 'unavailable', reason: 'capacity' });
        const id = randomUUID();
        pairs.set(id, { vision, watcher: socket, created: Date.now(), connected: false });
        send(socket, { type: 'session', id, battery: vision.battery ?? null });
        send(vision, { type: 'session', id, quality: msg.quality });
        return;
    }
    const pair = pairs.get(msg.id);
    if (!pair || (pair.watcher !== socket && pair.vision !== socket)) return;
    if (msg.type === 'end') {
        return end(msg.id, pair.vision === socket && msg.reason === 'publisher-error' ? 'publisher-error' : 'closed');
    }
    if (msg.type === 'connected' && pair.vision === socket) { pair.connected = true; return; }
    const target = pair.vision === socket ? pair.watcher : pair.vision;
    if (msg.type === 'offer' && pair.watcher === socket && typeof msg.sdp === 'string' && msg.sdp.length <= 32000 ||
        msg.type === 'answer' && pair.vision === socket && typeof msg.sdp === 'string' && msg.sdp.length <= 32000) {
        return send(target, { type: msg.type, id: msg.id, sdp: msg.sdp });
    }
    if (msg.type === 'ice' && msg.candidate && typeof msg.candidate.candidate === 'string' &&
        msg.candidate.candidate.length <= 1500 && Number.isInteger(msg.candidate.sdpMLineIndex) &&
        (typeof msg.candidate.sdpMid === 'string' || msg.candidate.sdpMid === null)) {
        send(target, { type: 'ice', id: msg.id, candidate: msg.candidate });
    }
}

const handleUnified = unifiedRoutes({ db, dbPath, prefix, auth, requestBody, response });
const handlePcRelease = pcReleaseRoutes({ dbPath, prefix, response,
    publicKey: process.env.CAMVORYX_PC_UPDATE_PUBLIC_KEY?.replaceAll('\\n', '\n') });
const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    try {
        if (await handleUnified(req, res, pathname)) return;
        if (await handlePcRelease(req, res, pathname)) return;
        if (pathname === prefix + '/lan/key' && req.method === 'POST') {
            const device = auth(req);
            if (!device) return response(res, 401, { error: 'Oturum doğrulanamadı.' });
            ensureLanKey.run(device.account, randomBytes(32).toString('base64url'));
            return response(res, 200, { key: getLanKey.get(device.account).secret });
        }
        const asset = panelFiles.get(pathname);
        if (req.method === 'GET' && asset) {
            res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
            return res.end(asset.content);
        }
        if (pathname === diagnosticsPath + '/login' && req.method === 'POST') return await diagnosticsLogin(req, res);
        if (pathname.startsWith(diagnosticsPath + '/')) {
            const token = diagnosticsToken(req);
            const session = diagnosticsSessions.get(token);
            if (!session || session.expires <= Date.now()) return response(res, 401, { error: 'Oturum gerekli.' });
            if (pathname === diagnosticsPath + '/logout' && req.method === 'POST') {
                await requestBody(req);
                diagnosticsSessions.delete(token);
                diagnosticsCookie(res, '', 0);
                return response(res, 200, { ok: true });
            }
            if (pathname === diagnosticsPath + '/status' && req.method === 'GET') {
                return response(res, 200, { devices: diagnosticsStatus(session.account), watchers: watcherStatus(session.account) });
            }
            if (pathname === diagnosticsPath + '/watcher-settings' && req.method === 'POST') {
                return await diagnosticsAutomation(req, res, session.account, 'watcher');
            }
            if (pathname === diagnosticsPath + '/vision-settings' && req.method === 'POST') {
                return await diagnosticsAutomation(req, res, session.account, 'vision');
            }
            if (pathname === diagnosticsPath + '/log' && req.method === 'POST') return await diagnosticsLog(req, res, session.account);
            if (pathname === diagnosticsPath + '/control' && req.method === 'POST') return await diagnosticsControl(req, res, session.account);
        }
        if (pathname === prefix + '/health' && req.method === 'GET') return response(res, 200, { status: 'ok' });
        if (pathname === prefix + '/register' && req.method === 'POST') return await signIn(req, res, true);
        if (pathname === prefix + '/login' && req.method === 'POST') return await signIn(req, res, false);
        if (pathname === prefix + '/report' && req.method === 'POST') {
            const device = auth(req);
            if (!device) return response(res, 401, {});
            if (reportOwner && device.username !== reportOwner) return response(res, 403, {});
            if (!queueReport) return response(res, 503, {});
            return response(res, queueReport(device, await requestBody(req, 24000)), {});
        }
        if (pathname === prefix + '/logout' && req.method === 'POST') {
            const device = auth(req);
            if (device) {
                remove.run(device.account, device.id, device.token);
                byDevice.get(deviceKey(device.account, device.id))?.close(1000, 'logout');
            }
            return response(res, 200, {});
        }
        return response(res, 404, { error: 'Uç bulunamadı.' });
    } catch (error) {
        if (!res.headersSent) response(res, error instanceof SyntaxError ? 400 : 503, { error: 'İstek işlenemedi.' });
    }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 40000, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
    const device = req.url === prefix + '/signal' ? auth(req) : null;
    if (!device) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    wss.handleUpgrade(req, socket, head, connection => {
        const key = deviceKey(device.account, device.id);
        byDevice.get(key)?.terminate();
        byDevice.set(key, connection);
        connection.device = device;
        connection.alive = true;
        connection.on('error', () => {});
        connection.on('pong', () => { connection.alive = true; });
        connection.on('message', (payload, binary) => {
            if (binary) return connection.close(1003);
            try { handleMessage(connection, JSON.parse(payload.toString('utf8'))); } catch { connection.close(1008); }
        });
        connection.on('close', (code, reason) => {
            connection.pendingDiagnosticLog?.complete(null);
            connection.pendingControl?.complete(null);
            if (connection.memorySample && byDevice.get(key) === connection) {
                saveSample.run(device.account, device.id, JSON.stringify(connection.memorySample));
            }
            const normal = code === 1000 && ['stopped', 'watcher idle', 'refresh', 'logout'].includes(reason.toString());
            for (const [id, pair] of pairs) {
                if (pair.vision === connection || pair.watcher === connection) end(id, normal ? 'closed' : 'peer-lost');
            }
            if (byDevice.get(key) === connection) byDevice.delete(key);
            presence(device.account);
        });
        send(connection, { type: 'hello', deviceId: device.id });
        if (device.role === 'watcher') send(connection, { type: 'devices', devices: list(device.account) });
    });
});

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of authAttempts) if (entry.expiry < now) authAttempts.delete(key);
    for (const [id, pair] of pairs) if (!pair.connected && now - pair.created > 45000) end(id, 'timeout');
    for (const socket of wss.clients) {
        if (!socket.alive) socket.terminate();
        else { socket.alive = false; socket.ping(); }
    }
}, 30000).unref();

server.listen(Number(process.env.PORT || 18741), process.env.HOST || '127.0.0.1');
