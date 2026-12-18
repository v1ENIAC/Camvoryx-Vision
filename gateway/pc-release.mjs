import { createHash, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function pcReleaseRoutes({ dbPath, prefix, response, publicKey }) {
    const directory = join(dirname(dbPath), 'pc-releases');
    const route = prefix + '/pc/release/';
    const uploadPath = prefix + '/pc/bridge/release';
    const secret = process.env.CAMVORYX_PC_BRIDGE_KEY || '';
    const latestFile = join(directory, 'latest.json');
    let uploading = false;

    async function current() {
        try { return JSON.parse(await readFile(latestFile, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    }
    function authenticate(input) {
        const expected = Buffer.from('Bearer ' + secret);
        const provided = Buffer.from(input || '');
        return secret.length >= 32 && expected.length === provided.length && timingSafeEqual(expected, provided);
    }
    function compare(a, b) {
        const installed = a.split('.').map(Number);
        const incoming = b.split('.').map(Number);
        for (let position = 0; position < 3; position++) {
            if (incoming[position] !== installed[position]) return incoming[position] - installed[position];
        }
        return 0;
    }

    return async function handle(req, res, pathname) {
        if (req.method === 'PUT' && pathname === uploadPath) {
            if (!authenticate(req.headers.authorization)) { response(res, 401, { error: 'Unauthorized' }); return true; }
            if (uploading) { response(res, 409, { error: 'Upload in progress' }); return true; }
            const { 'x-release-version': version, 'x-release-sha256': sha256,
                'x-release-signature': signature, 'content-length': length } = req.headers;
            const size = Number(length);
            if (!publicKey || typeof version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) ||
                typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
                !Number.isSafeInteger(size) || size <= 0 || size > 240 * 1024 * 1024 ||
                typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature) ||
                !verify(null, Buffer.from(version + '\n' + sha256 + '\n' + size + '\n'), publicKey, Buffer.from(signature, 'base64url'))) {
                response(res, 400, { error: 'Invalid release signature or metadata' });
                return true;
            }
            uploading = true;
            const temp = join(directory, randomUUID() + '.tmp');
            const manifest = temp + '.json';
            try {
                const existing = await current();
                if (existing && compare(existing.version, version) <= 0) {
                    response(res, existing.sha256 === sha256 ? 200 : 409, { version: existing.version });
                    return true;
                }
                await mkdir(directory, { recursive: true, mode: 0o700 });
                let bytes = 0;
                const hash = createHash('sha256');
                const check = new Transform({
                    transform(chunk, _encoding, done) {
                        bytes += chunk.length;
                        if (bytes > size) return done(new Error('Invalid release size'));
                        hash.update(chunk);
                        done(null, chunk);
                    },
                });
                await pipeline(req, check, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
                if (bytes !== size || hash.digest('hex') !== sha256) {
                    response(res, 400, { error: 'Invalid release bytes' });
                    return true;
                }
                await rename(temp, join(directory, sha256 + '.exe'));
                await writeFile(manifest, JSON.stringify({ version, sha256, size, signature }), { mode: 0o600 });
                await rename(manifest, latestFile);
                response(res, 201, { version });
            } finally {
                uploading = false;
                await rm(temp, { force: true });
                await rm(manifest, { force: true });
            }
            return true;
        }
        if (!pathname.startsWith(route) || !['GET', 'HEAD'].includes(req.method)) return false;
        const release = await current();
        const file = pathname.slice(route.length);
        if (file === 'latest.json') {
            if (release) response(res, 200, release);
            else response(res, 404, { error: 'No release' });
            return true;
        }
        if (!/^[0-9a-f]{64}\.exe$/.test(file)) return false;
        const target = join(directory, file);
        const info = await stat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!info?.isFile()) { response(res, 404, { error: 'No release' }); return true; }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size,
            'Content-Disposition': 'attachment; filename="Camvoryx-PC-Setup.exe"',
            'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff' });
        if (req.method === 'HEAD') res.end();
        else {
            const stream = createReadStream(target);
            stream.on('error', () => res.destroy());
            res.on('close', () => stream.destroy());
            stream.pipe(res);
        }
        return true;
    };
}
