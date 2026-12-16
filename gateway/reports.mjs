import nodemailer from 'nodemailer';

const labels = { vision: 'Vision', watcher: 'Watcher' };
const events = new Set(['process-exit', 'java-crash', 'camera', 'connection', 'stream', 'renderer', 'thermal', 'service']);

function validReport(body) {
    return body && typeof body.id === 'string' && /^[a-z0-9-]{8,64}$/.test(body.id) && events.has(body.event)
        && typeof body.log === 'string' && body.log.length > 0 && body.log.length <= 5000;
}

export function reportQueue(db, owner, send) {
    if (!owner) return null;
    db.exec(`CREATE TABLE IF NOT EXISTS report_outbox (
        account TEXT NOT NULL, device TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL,
        role TEXT NOT NULL, body TEXT NOT NULL, queued INTEGER NOT NULL,
        PRIMARY KEY (account, device, id)
    )`);
    const insert = db.prepare('INSERT OR IGNORE INTO report_outbox VALUES (?,?,?,?,?,?,?)');
    const count = db.prepare('SELECT COUNT(*) AS count FROM report_outbox WHERE owner=?');
    const queued = db.prepare('SELECT 1 FROM report_outbox WHERE account=? AND device=? AND id=?');
    const waiting = db.prepare('SELECT * FROM report_outbox WHERE owner=? ORDER BY queued LIMIT 8');
    const remove = db.prepare('DELETE FROM report_outbox WHERE account=? AND device=? AND id=?');
    let draining = false;
    async function drain() {
        if (!send || draining) return;
        draining = true;
        try {
            for (const row of waiting.all(owner)) {
                const status = await send({ account: row.account, id: row.device, role: row.role, username: owner }, JSON.parse(row.body));
                if (status === 200) remove.run(row.account, row.device, row.id);
                else if (status === 503) break;
            }
        } finally {
            draining = false;
        }
    }
    if (send) setInterval(() => { drain().catch(() => {}); }, 30000).unref();
    return (device, body) => {
        if (device.username !== owner) return 403;
        if (!labels[device.role] || !validReport(body)) return 400;
        if (queued.get(device.account, device.id, body.id)) return 202;
        if (count.get(owner).count >= 500) return 429;
        insert.run(device.account, device.id, body.id, owner, device.role,
            JSON.stringify({ id: body.id, event: body.event, log: body.log }), Date.now());
        drain().catch(() => {});
        return 202;
    };
}

export function reportMailer(db, env = process.env, transport) {
    const owner = env.CAMVORYX_REPORT_ACCOUNT?.trim().toLowerCase();
    const from = env.CAMVORYX_SMTP_FROM?.trim();
    const to = env.CAMVORYX_REPORT_TO?.trim();
    const mailbox = /^[^\s@,<>\r\n]+@[^\s@,<>\r\n]+\.[^\s@,<>\r\n]+$/;
    if (!owner || !mailbox.test(from || '') || !mailbox.test(to || '')) return null;
    if (!transport) {
        const { CAMVORYX_SMTP_HOST: host, CAMVORYX_SMTP_USER: user, CAMVORYX_SMTP_PASSWORD: pass } = env;
        const port = Number(env.CAMVORYX_SMTP_PORT || 465);
        if (!host || !user || !pass || ![465, 587].includes(port)) return null;
        transport = nodemailer.createTransport({
            host, port, secure: port === 465, requireTLS: port === 587, auth: { user, pass },
            connectionTimeout: 6000, greetingTimeout: 6000, socketTimeout: 10000,
            disableFileAccess: true, disableUrlAccess: true
        });
    }
    db.exec(`CREATE TABLE IF NOT EXISTS report_delivery (
        account TEXT NOT NULL, device TEXT NOT NULL, id TEXT NOT NULL, sent INTEGER NOT NULL,
        PRIMARY KEY (account, device, id)
    )`);
    const delivered = db.prepare('SELECT 1 FROM report_delivery WHERE account=? AND device=? AND id=?');
    const daily = db.prepare('SELECT COUNT(*) AS count FROM report_delivery WHERE account=? AND device=? AND sent>?');
    const mark = db.prepare('INSERT INTO report_delivery VALUES (?,?,?,?)');
    const purge = db.prepare('DELETE FROM report_delivery WHERE sent<?');
    const pending = new Set();
    return async (device, body) => {
        if (device.username !== owner) return 403;
        if (!validReport(body)) return 400;
        const role = labels[device.role];
        if (!role) return 400;
        const { account, id: deviceId } = device;
        if (delivered.get(account, deviceId, body.id)) return 200;
        const key = account + '/' + deviceId + '/' + body.id;
        const now = Date.now();
        if (pending.has(key) || pending.size >= 4 || daily.get(account, deviceId, now - 86400000).count >= 40) return 429;
        pending.add(key);
        try {
            const result = await transport.sendMail({
                from, to, subject: 'Camvoyrx-' + role, text: 'Camvoryx ' + role + ' · ' + body.event,
                messageId: '<' + deviceId + '.' + body.id + '@' + from.split('@')[1] + '>',
                attachments: [{ filename: 'Camvoryx-' + role + '.log.txt', content: body.log, contentType: 'text/plain; charset=utf-8' }]
            });
            if (!result.accepted?.length) return 503;
            mark.run(account, deviceId, body.id, now);
            purge.run(now - 30 * 86400000);
            return 200;
        } catch {
            return 503;
        } finally {
            pending.delete(key);
        }
    };
}
