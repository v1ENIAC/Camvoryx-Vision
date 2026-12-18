import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const limit = 64 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const allowedEvents = new Set(['java-crash', 'process-exit', 'renderer', 'thermal', 'connection', 'service', 'stream',
    'closed', 'stream-ended', 'watcher-ended', 'watcher-direct-failed', 'watcher-remote-interruption', 'watcher-signal-lost']);

function safeLog(input) {
    if (typeof input !== 'string') return '';
    return input.split('\n').filter(line =>
        /^\d{4}-\d\d-\d\dT[\d:.]+Z (?:Ubuntu kontrol bağlantısı koptu \([A-Za-zÇĞİÖŞÜçğıöşü 0-9-]{1,80}\)\.(?: Yeniden deneme: \d{1,3} sn\.)?|Ubuntu hazır bağlantısı doğrulandı\.|Kamera kaynağı kapatıldı\.)$/.test(line) ||
        /^[\w.$]+(?:Exception|Error)$/.test(line) ||
        /^\s*at (?:net\.camvoryx\.|org\.webrtc\.|java\.|android\.)[\w.$<>]+(?:\([\w. :]+\))?$/.test(line)
    ).map(line => line.slice(0, 200)).slice(-20).join('\n');
}

export function unifiedRoutes({ db, dbPath, prefix, auth, requestBody, response }) {
    const root = prefix + '/unified';
    const dir = join(dirname(dbPath), 'unified-release');
    const latestPath = join(dir, 'latest.json');
    const secret = process.env.CAMVORYX_UNIFIED_BRIDGE_KEY || '';
    const knownSecret = createHash('sha256').update('Bearer ' + secret).digest();
    const canBridge = req => secret.length >= 32 && timingSafeEqual(knownSecret,
        createHash('sha256').update(req.headers.authorization || '').digest());
    db.exec('CREATE TABLE IF NOT EXISTS unified_report (id TEXT PRIMARY KEY, client_event TEXT NOT NULL,' +
        ' account TEXT NOT NULL, source TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL, sent INTEGER,' +
        ' UNIQUE(account, source, client_event)); CREATE INDEX IF NOT EXISTS unified_report_pending ON unified_report(sent, created);');
    const insert = db.prepare('INSERT OR IGNORE INTO unified_report VALUES (?,?,?,?,?,?,NULL)');
    const quota = db.prepare('SELECT count(*) AS total FROM unified_report WHERE account=? AND created>?');
    const pending = db.prepare('SELECT id,created,body FROM unified_report WHERE sent IS NULL ORDER BY created LIMIT 8');
    const mark = db.prepare('UPDATE unified_report SET sent=? WHERE id=? AND sent IS NULL');
    const prune = db.prepare('DELETE FROM unified_report WHERE created<?');
    let uploading = false;
    const latest = async () => {
        try { return JSON.parse(await readFile(latestPath, 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };

    async function upload(req, res) {
        const versionCode = Number(req.headers['x-camvoryx-version-code']);
        const versionName = req.headers['x-camvoryx-version-name'];
        const sha256 = req.headers['x-camvoryx-sha256'];
        const size = Number(req.headers['content-length']);
        if (!Number.isSafeInteger(versionCode) || versionCode < 1 || !/^\d+\.\d+\.\d+$/.test(versionName || '') ||
                !hashPattern.test(sha256 || '') || !Number.isSafeInteger(size) || size < 1024 || size > limit) {
            return response(res, 400, { error: 'Invalid release metadata' });
        }
        if (uploading) return response(res, 409, { error: 'Upload already running' });
        uploading = true;
        const temporary = join(dir, randomUUID() + '.part');
        const manifest = temporary + '.json';
        try {
            const current = await latest();
            if (current && current.versionCode >= versionCode) {
                req.resume();
                return response(res, current.sha256 === sha256 ? 200 : 409, { versionCode: current.versionCode });
            }
            await mkdir(dir, { recursive: true });
            let received = 0;
            const hash = createHash('sha256');
            const checksum = new Transform({ transform(chunk, _, done) {
                received += chunk.length;
                if (received > size) return done(Error('Unexpected upload length'));
                hash.update(chunk);
                done(null, chunk);
            } });
            await pipeline(req, checksum, createWriteStream(temporary, { flags: 'wx' }));
            if (received !== size || hash.digest('hex') !== sha256) return response(res, 400, { error: 'APK hash mismatch' });
            await rename(temporary, join(dir, sha256 + '.apk'));
            await writeFile(manifest, JSON.stringify({ packageName: 'io.github.v1eniac.camvoryx', versionCode, versionName, sha256 }));
            await rename(manifest, latestPath);
            return response(res, 201, { versionCode });
        } finally {
            uploading = false;
            await Promise.all([temporary, manifest].map(file => unlink(file).catch(() => {})));
        }
    }

    return async function handle(req, res, path) {
        if (!path.startsWith(root + '/')) return false;
        const route = path.slice(root.length);
        if (route === '/release/latest.json' && req.method === 'GET') {
            const info = await latest();
            response(res, info ? 200 : 404, info || {});
        } else if (req.method === 'GET' && /^\/release\/[a-f0-9]{64}\.apk$/.test(route)) {
            const file = join(dir, route.split('/').at(-1));
            const info = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
            if (!info?.isFile()) response(res, 404, {});
            else {
                res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': info.size,
                    'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Disposition': 'attachment; filename="Camvoryx.apk"',
                    'X-Content-Type-Options': 'nosniff' });
                await pipeline(createReadStream(file), res);
            }
        } else if (route === '/report' && req.method === 'POST') {
            const device = auth(req);
            if (!device || device.role !== 'vision') { response(res, 401, {}); return true; }
            const input = await requestBody(req, 5500);
            if (!/^(?:[a-f0-9-]{36}|(?:java|exit)-[0-9]{13})$/.test(input?.id) || !allowedEvents.has(input.event) ||
                    typeof input.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(input.version) ||
                    !Number.isInteger(input.sdk) || input.sdk < 30 || input.sdk > 100) {
                response(res, 400, {}); return true;
            }
            const now = Date.now();
            if (quota.get(device.account, now - 86400000).total >= 60) { response(res, 429, {}); return true; }
            insert.run(randomUUID(), input.id, device.account, device.id, now, JSON.stringify({
                event: input.event, version: input.version, sdk: input.sdk, log: safeLog(input.log)
            }));
            response(res, 202, {});
        } else if (route.startsWith('/bridge/')) {
            if (!canBridge(req)) { response(res, 401, {}); return true; }
            if (route === '/bridge/release' && req.method === 'PUT') await upload(req, res);
            else if (route === '/bridge/reports' && req.method === 'GET') {
                prune.run(Date.now() - 30 * 86400000);
                response(res, 200, { reports: pending.all().map(({ id, created, body }) => ({ id, created, ...JSON.parse(body) })) });
            } else if (route === '/bridge/report-ack' && req.method === 'POST') {
                const input = await requestBody(req);
                if (!/^[a-f0-9-]{36}$/.test(input?.id)) response(res, 400, {});
                else { mark.run(Date.now(), input.id); response(res, 200, {}); }
            } else response(res, 404, {});
        } else response(res, 404, {});
        return true;
    };
}
