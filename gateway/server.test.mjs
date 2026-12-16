import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

test('same-account battery, session teardown and the five-device quota', { timeout: 15000 }, async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'camvoryx-'));
    const reserve = createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = reserve.address().port;
    reserve.close();
    await once(reserve, 'close');
    const root = `http://127.0.0.1:${port}/camvoryx-api`;
    const runner = spawn(process.execPath, ['server.mjs'], {
        cwd: new URL('.', import.meta.url),
        env: { ...process.env, CAMVORYX_DB: join(scratch, 'accounts.sqlite'), PORT: String(port),
            CAMVORYX_REPORT_ACCOUNT: 'account', CAMVORYX_SMTP_HOST: '' },
        stdio: 'ignore'
    });
    const sockets = [];
    const register = (username, role, create = false, deviceId = randomUUID()) => fetch(root + (create ? '/register' : '/login'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, role, deviceId, password: 'fixture-password', name: role })
    });
    function connect(token) {
        const socket = new WebSocket(root.replace('http:', 'ws:') + '/signal', { headers: { Authorization: 'Bearer ' + token } });
        sockets.push(socket);
        const messages = [];
        socket.on('message', payload => messages.push(JSON.parse(payload.toString())));
        return {
            send: data => socket.send(JSON.stringify(data)),
            read: async predicate => {
                for (let i = 0; i < 150; i++) {
                    const index = messages.findIndex(predicate);
                    if (index !== -1) return messages.splice(index, 1)[0];
                    await delay(20);
                }
                assert.fail('Expected gateway message not received');
            }
        };
    }
    try {
        for (let tries = 0; tries < 100; tries++) {
            if (await fetch(root + '/health').then(r => r.ok).catch(() => false)) break;
            await delay(25);
        }
        const visionResponse = await register('account', 'vision', true);
        assert.equal(visionResponse.status, 201);
        const visionIdentity = await visionResponse.json();
        const watcherResponse = await register('account', 'watcher');
        assert.equal(watcherResponse.status, 200);
        const viewerIdentity = await watcherResponse.json();
        const rivalIdentity = await (await register('other', 'watcher', true)).json();
        const vision = connect(visionIdentity.token);
        const viewer = connect(viewerIdentity.token);
        const rival = connect(rivalIdentity.token);
        await Promise.all([vision, viewer, rival].map(peer => peer.read(message => message.type === 'hello')));
        vision.send({ type: 'ready', diagnostics: true });
        await vision.read(message => message.type === 'ready');
        vision.send({ type: 'battery', percent: 66, charging: true });
        const visible = await viewer.read(message => message.devices?.some(device => device.battery?.percent === 66));
        assert.equal(visible.devices[0].battery.charging, true);
        const hidden = await rival.read(message => message.type === 'devices');
        assert.deepEqual(hidden.devices, []);
        const dashboard = root + '/diagnostics';
        const panel = await fetch(dashboard);
        assert.match(await panel.text(), /Camvoryx canlı tanılama/);
        assert.match(panel.headers.get('content-security-policy'), /frame-ancestors 'none'/);
        const credentials = (username, password = 'fixture-password') => fetch(dashboard + '/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password })
        });
        assert.equal((await fetch(dashboard + '/status')).status, 401);
        assert.equal((await credentials('other')).status, 401);
        assert.equal((await credentials('account', 'wrong-password')).status, 401);
        const panelLogin = await credentials('account');
        assert.equal(panelLogin.status, 200);
        const sessionCookie = panelLogin.headers.get('set-cookie');
        assert.match(sessionCookie, /HttpOnly; Secure; SameSite=Strict/);
        const cookie = sessionCookie.split(';')[0];
        const status = () => fetch(dashboard + '/status', { headers: { Cookie: cookie } }).then(response => response.json());
        assert.equal((await status()).devices[0].supported, true);
        await vision.read(message => message.type === 'diagnostics-memory');
        vision.send({ type: 'diagnostics-memory', totalKiB: 6000000, availableKiB: 2000000, visionKiB: 160000,
            nativeKiB: 40000, viewers: 1, lowMemory: false });
        let sample;
        for (let i = 0; i < 30 && !sample; i++) {
            sample = (await status()).devices[0].memory;
            if (!sample) await delay(20);
        }
        assert.equal(sample?.visionKiB, 160000);
        assert.equal(sample?.peakKiB, 160000);
        const requestLog = fetch(dashboard + '/log', {
            method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: visionIdentity.deviceId })
        });
        const logRequest = await vision.read(message => message.type === 'diagnostics-log');
        vision.send({ type: 'diagnostics-log', id: logRequest.id, log: 'Camvoryx Vision fixture log' });
        const liveLog = await requestLog.then(response => response.json());
        assert.equal(liveLog.source, 'live');
        assert.equal(liveLog.log, 'Camvoryx Vision fixture log');
        await fetch(dashboard + '/logout', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal((await fetch(dashboard + '/status', { headers: { Cookie: cookie } })).status, 401);
        rival.send({ type: 'watch', deviceId: visionIdentity.deviceId, quality: 'hd' });
        await rival.read(message => message.type === 'unavailable');
        viewer.send({ type: 'watch', deviceId: visionIdentity.deviceId, quality: 'sd' });
        const matching = await viewer.read(message => message.type === 'session');
        assert.equal((await vision.read(message => message.type === 'session')).id, matching.id);
        viewer.send({ type: 'offer', id: matching.id, sdp: 'synthetic-sdp' });
        assert.equal((await vision.read(message => message.type === 'offer')).sdp, 'synthetic-sdp');
        viewer.send({ type: 'end', id: matching.id });
        assert.equal((await vision.read(message => message.type === 'end')).id, matching.id);
        for (let i = 0; i < 3; i++) assert.equal((await register('account', 'watcher')).status, 200);
        assert.equal((await register('account', 'watcher')).status, 409);
        assert.equal((await register('account', 'watcher', false, viewerIdentity.deviceId)).status, 200);
    } finally {
        for (const socket of sockets) socket.terminate();
        runner.kill();
        if (runner.exitCode == null && runner.signalCode == null) await once(runner, 'exit');
        await rm(scratch, { recursive: true, force: true });
    }
});
