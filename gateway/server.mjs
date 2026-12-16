import { createHash, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { reportMailer, reportQueue } from './reports.mjs';

const scrypt = promisify(derive);
const dbPath = resolve(process.env.CAMVORYX_DB || 'data/camvoryx.sqlite');
const prefix = (process.env.CAMVORYX_PREFIX || '/camvoryx-api').replace(/\/$/, '');
mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dbPath);
const reportOwner = process.env.CAMVORYX_REPORT_ACCOUNT?.trim().toLowerCase();
const queueReport = reportQueue(db, reportOwner, reportMailer(db));
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, password BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS device (account TEXT REFERENCES account(id), id TEXT, name TEXT NOT NULL, role TEXT NOT NULL,
    token TEXT UNIQUE, PRIMARY KEY (account,id));
`);

const accounts = db.prepare('SELECT * FROM account WHERE username=?');
const authorized = db.prepare('SELECT d.*, a.username FROM device d JOIN account a ON d.account=a.id WHERE d.token=?');
const devices = db.prepare('SELECT id,name,role FROM device WHERE account=? ORDER BY name');
const put = db.prepare(`INSERT INTO device VALUES(?,?,?,?,?) ON CONFLICT(account,id) DO UPDATE
  SET name=excluded.name, role=excluded.role, token=excluded.token`);
const remove = db.prepare('DELETE FROM device WHERE account=? AND id=? AND token=?');
const byDevice = new Map();
const pairs = new Map();
const authAttempts = new Map();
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

async function signIn(req, res, create) {
    const data = await requestBody(req);
    const username = typeof data.username === 'string' ? data.username.trim().toLowerCase() : '';
    const password = data.password;
    const id = typeof data.deviceId === 'string' ? data.deviceId : '';
    const role = data.role;
    const name = typeof data.name === 'string' ? data.name.trim().slice(0, 60) : '';
    if (!/^[a-z0-9_.-]{3,32}$/.test(username) || typeof password !== 'string' || password.length < 8 ||
        password.length > 128 || !uuid.test(id) || !['vision', 'watcher'].includes(role) || !name) {
        return response(res, 400, { error: 'Kullanıcı adı 3–32 karakter, şifre 8–128 karakter olmalı.' });
    }
    if (!attemptAllowed(req, username)) return response(res, 429, { error: 'Çok fazla deneme. Biraz sonra tekrar deneyin.' });
    let account = accounts.get(username);
    const salt = account?.salt || randomBytes(16);
    if (pendingAuthentication >= 8) return response(res, 429, { error: 'Sunucu yoğun. Biraz sonra tekrar deneyin.' });
    pendingAuthentication++;
    let key;
    try { key = await scrypt(password, salt, 32); }
    finally { pendingAuthentication--; }
    if (create) {
        if (accounts.get(username)) return response(res, 409, { error: 'Bu kullanıcı adı kullanımda.' });
        account = { id: randomUUID() };
        db.prepare('INSERT INTO account VALUES(?,?,?,?)').run(account.id, username, salt, key);
    } else if (!account || !timingSafeEqual(Buffer.from(account.password), key)) {
        return response(res, 401, { error: 'Kullanıcı adı veya şifre hatalı.' });
    }
    const registered = devices.all(account.id);
    if (registered.length >= 5 && !registered.some(device => device.id === id)) {
        return response(res, 409, { error: 'Bu hesapta 5 cihaz sınırına ulaşıldı.' });
    }
    const token = randomBytes(32).toString('base64url');
    put.run(account.id, id, name, role, digest(token));
    byDevice.get(deviceKey(account.id, id))?.terminate();
    presence(account.id);
    response(res, create ? 201 : 200, { username, name, token, deviceId: id, deviceCount: devices.all(account.id).length });
}

function send(socket, message) {
    if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 262144) socket.send(JSON.stringify(message));
}

function list(account) {
    return devices.all(account).filter(device => device.role === 'vision').map(device => {
        const socket = byDevice.get(deviceKey(account, device.id));
        return { ...device, ready: socket?.ready === true, battery: socket?.battery ?? null };
    });
}

function presence(account) {
    const message = { type: 'devices', devices: list(account) };
    for (const socket of byDevice.values()) {
        if (socket.device.account !== account) continue;
        if (socket.device.role === 'watcher') send(socket, message);
        else send(socket, { type: 'deviceCount', count: devices.all(account).length });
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
    if (role === 'vision' && msg.type === 'ready') {
        socket.ready = true;
        if (typeof msg.name === 'string' && msg.name.trim()) {
            db.prepare('UPDATE device SET name=? WHERE account=? AND id=?').run(msg.name.trim().slice(0, 60), account, socket.device.id);
        }
        presence(account);
        return send(socket, { type: 'ready' });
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

const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    try {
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
