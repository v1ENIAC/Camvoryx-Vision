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
        const control = (command, headers = { Cookie: cookie }) => fetch(dashboard + '/control', {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: visionIdentity.deviceId, ...command })
        });
        assert.equal((await control({ publishing: false }, {})).status, 401);
        assert.equal((await control({ publishing: false })).status, 409);
        assert.equal((await control({ publishing: false, deviceId: rivalIdentity.deviceId })).status, 404);
        const config = { camera: 'back', profile: 'normal', mic: false,
            levels: Array.from({ length: 8 }, () => ({ enabled: true, fps: 2 })) };
        const publishState = (id, publishing, configValue = config) => vision.send({
            type: 'diagnostics-control', id, publishing, config: configValue, micAvailable: false, front: 1080, back: 2160
        });
        vision.send({ type: 'ready', diagnostics: true, control: true, publishing: true });
        await vision.read(message => message.type === 'ready');
        publishState('', true);
        for (let i = 0; i < 30 && !(await status()).devices[0].control; i++) await delay(20);
        assert.equal((await status()).devices[0].control.publishing, true);
        assert.equal((await control({ batterySaver: true })).status, 409);
        assert.equal((await control({ config: { ...config, levels: [] } })).status, 400);
        viewer.send({ type: 'watch', deviceId: visionIdentity.deviceId, quality: 'sd' });
        const existing = await viewer.read(message => message.type === 'session');
        await vision.read(message => message.type === 'session' && message.id === existing.id);
        const pause = control({ publishing: false });
        const pauseMessage = await vision.read(message => message.type === 'diagnostics-control');
        assert.equal(pauseMessage.publishing, false);
        publishState(pauseMessage.id, false);
        const ended = await viewer.read(message => message.type === 'end' && message.id === existing.id);
        assert.equal(ended.reason, 'closed');
        await vision.read(message => message.type === 'end' && message.id === existing.id);
        assert.equal((await pause).status, 200);
        viewer.send({ type: 'watch', deviceId: visionIdentity.deviceId, quality: 'sd' });
        await viewer.read(message => message.type === 'unavailable');
        const paused = (await status()).devices[0];
        assert.equal(paused.online, true);
        assert.equal(paused.control.publishing, false);
        publishState('', false, { ...config, batterySaver: false });
        for (let i = 0; i < 30 && (await status()).devices[0].control.config.batterySaver !== false; i++) await delay(20);
        assert.equal((await control({ publishing: true, batterySaver: true })).status, 400);
        const saverOn = control({ batterySaver: true });
        const saverMessage = await vision.read(message => message.type === 'diagnostics-control');
        assert.equal(saverMessage.batterySaver, true);
        publishState(saverMessage.id, false, { ...config, batterySaver: true });
        const saving = (await (await saverOn).json()).control;
        assert.equal(saving.config.batterySaver, true);
        assert.equal(saving.publishing, false);
        assert.deepEqual(saving.config.levels, config.levels);
        const change = control({ config: { ...config, profile: 'slow' } });
        const changeMessage = await vision.read(message => message.type === 'diagnostics-control');
        assert.equal(changeMessage.config.profile, 'slow');
        assert.ok(!Object.hasOwn(changeMessage.config, 'batterySaver'));
        publishState(changeMessage.id, false, { ...changeMessage.config, batterySaver: true });
        assert.equal((await (await change).json()).control.config.profile, 'slow');
        const resume = control({ publishing: true });
        const resumeMessage = await vision.read(message => message.type === 'diagnostics-control');
        publishState(resumeMessage.id, true, { ...changeMessage.config, batterySaver: true });
        const resumed = (await (await resume).json()).control;
        assert.equal(resumed.publishing, true);
        assert.equal(resumed.config.batterySaver, true);
        const watcherPath = dashboard + '/watcher-settings';
        const setWatcher = (deviceId, settings, authorized = true) => fetch(watcherPath, {
            method: 'POST', headers: { ...(authorized ? { Cookie: cookie } : {}), 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId, settings })
        });
        const watcherPrefs = { reconnect: false, screen: true, visibleSeconds: 12, dimSeconds: 8 };
        assert.equal((await setWatcher(viewerIdentity.deviceId, watcherPrefs, false)).status, 401);
        assert.equal((await setWatcher(rivalIdentity.deviceId, watcherPrefs)).status, 404);
        assert.equal((await setWatcher(viewerIdentity.deviceId, { ...watcherPrefs, dimSeconds: 4 })).status, 400);
        assert.equal((await setWatcher(viewerIdentity.deviceId, watcherPrefs)).status, 200);
        assert.equal((await status()).watchers[0].applied, false);
        viewer.send({ type: 'watcher-settings' });
        const queuedSettings = await viewer.read(message => message.type === 'watcher-settings');
        assert.deepEqual(queuedSettings.settings, watcherPrefs);
        viewer.send({ type: 'watcher-settings-applied', version: queuedSettings.version });
        for (let i = 0; i < 30 && !(await status()).watchers[0].applied; i++) await delay(20);
        assert.equal((await status()).watchers[0].applied, true);
        const edit = { type: 'watcher-settings', edit: randomUUID(), settings: { ...watcherPrefs, dimSeconds: 15 } };
        viewer.send(edit);
        const changedOnDevice = await viewer.read(message => message.edit === edit.edit);
        assert.equal(changedOnDevice.settings.dimSeconds, 15);
        const changedInPanel = await (await setWatcher(viewerIdentity.deviceId, watcherPrefs)).json();
        const pushed = await viewer.read(message => message.type === 'watcher-settings');
        assert.equal(pushed.version, changedInPanel.version);
        viewer.send(edit);
        const replayed = await viewer.read(message => message.edit === edit.edit);
        assert.equal(replayed.version, pushed.version);
        assert.deepEqual(replayed.settings, watcherPrefs);
        const visionPath = dashboard + '/vision-settings';
        const setVision = (deviceId, settings) => fetch(visionPath, {
            method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId, settings })
        });
        const visionPrefs = { reconnect: true, screen: true, visibleSeconds: 15, dimSeconds: 20 };
        assert.equal((await setVision(viewerIdentity.deviceId, visionPrefs)).status, 404);
        assert.equal((await setWatcher(visionIdentity.deviceId, watcherPrefs)).status, 404);
        assert.equal((await setVision(visionIdentity.deviceId, visionPrefs)).status, 200);
        assert.equal((await status()).devices[0].automation.applied, false);
        vision.send({ type: 'vision-settings' });
        const visionAutomation = await vision.read(message => message.type === 'vision-settings');
        assert.deepEqual(visionAutomation.settings, visionPrefs);
        vision.send({ type: 'vision-settings-applied', version: visionAutomation.version });
        for (let i = 0; i < 30 && !(await status()).devices[0].automation.applied; i++) await delay(20);
        assert.equal((await status()).devices[0].automation.applied, true);
        assert.equal((await status()).devices[0].control.config.batterySaver, true);
        assert.deepEqual((await status()).watchers[0].settings, watcherPrefs);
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
