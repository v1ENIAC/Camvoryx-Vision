import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { reportMailer, reportQueue } from './reports.mjs';

const config = { CAMVORYX_REPORT_ACCOUNT: 'owner', CAMVORYX_SMTP_FROM: 'sender@example.test', CAMVORYX_REPORT_TO: 'recipient@example.test' };
const device = { account: 'account.fixture', username: 'owner', id: 'device.fixture', role: 'vision' };
const report = { id: 'report-example-1', event: 'stream', log: 'Example connection failure.' };

test('reports go to the configured recipient and use the authenticated role', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const messages = [];
    const send = reportMailer(db, config, { sendMail: async message => {
        messages.push(message);
        return { accepted: [message.to] };
    } });
    assert.equal(await send({ ...device, username: 'someone-else' }, report), 403);
    assert.equal(await send(device, { ...report, id: undefined }), 400);
    assert.equal(await send(device, { ...report, to: 'external@example.test' }), 200);
    assert.equal(await send(device, report), 200);
    assert.equal(await send({ ...device, id: 'watcher.fixture', role: 'watcher' }, report), 200);
    assert.deepEqual(messages.map(message => message.subject), ['Camvoyrx-Vision', 'Camvoyrx-Watcher']);
    assert.ok(messages.every(message => message.to === config.CAMVORYX_REPORT_TO));
    assert.equal(messages[0].attachments[0].content, report.log);
});

test('unaccepted messages may be retried and acknowledged reports are deduplicated', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let attempts = 0;
    const send = reportMailer(db, config, { sendMail: async () =>
        ({ accepted: ++attempts === 1 ? [] : [config.CAMVORYX_REPORT_TO] }) });
    assert.equal(await send(device, report), 503);
    assert.equal(await send(device, report), 200);
    assert.equal(await send(device, report), 200);
    assert.equal(attempts, 2);
    assert.equal(reportMailer(db, {}, {}), null);
});

test('owner reports stay in the durable outbox when SMTP is unavailable', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const queue = reportQueue(db, 'owner', null);
    assert.equal(queue({ ...device, username: 'another-account' }, report), 403);
    assert.equal(queue(device, report), 202);
    assert.equal(queue(device, report), 202);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM report_outbox').get().count, 1);
    assert.equal(JSON.parse(db.prepare('SELECT body FROM report_outbox').get().body).log, report.log);
});

test('pending reports leave the outbox when SMTP acknowledges delivery', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let confirmed;
    const delivered = new Promise(resolve => { confirmed = resolve; });
    const send = reportMailer(db, config, { sendMail: async message => {
        confirmed(message.subject);
        return { accepted: [config.CAMVORYX_REPORT_TO] };
    } });
    const queue = reportQueue(db, 'owner', send);
    assert.equal(queue(device, report), 202);
    assert.equal(await delivered, 'Camvoyrx-Vision');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM report_outbox').get().count, 0);
});
