const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { createNotifyServer } = require('../src/notifyServer');
const { loadConfig } = require('../src/config');

const TOKEN = 'test-token-0123456789-0123456789-abc';
const ADMINS = [111, 222];

const waitFor = async (cond, ms = 3000) => {
    const limit = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > limit) throw new Error('waitFor: tiempo agotado');
        await new Promise((r) => setTimeout(r, 5));
    }
};

const transient = () => new Error('simulated network error');
const permanent = () => Object.assign(new Error('simulated 403'), { permanent: true });

/** Arranca un receptor en un puerto efímero, con `send` y log de prueba. */
async function setup(t, options = {}) {
    const sent = [];
    const logs = [];
    const record = (level) => (...args) => logs.push(`${level} ${args.join(' ')}`);
    const log = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
    const server = createNotifyServer({
        port: 0,
        token: TOKEN,
        adminIds: ADMINS,
        send: async (chatId, html) => { sent.push([chatId, html]); },
        log,
        retryDelays: [5, 5],
        closeTimeout: 200,
        ...options,
    });
    const { port, address } = await server.start();
    t.after(() => server.close());

    /** `body` puede ser un objeto (se envía como JSON), una cadena o una lista de trozos (sin Content-Length). */
    const request = ({ method = 'POST', url = '/notify', headers = {}, body } = {}) => new Promise((resolve, reject) => {
        const all = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...headers };
        for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: all, agent: false }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        if (Array.isArray(body)) {
            body.forEach((chunk) => req.write(chunk));
            req.end();
        } else {
            req.end(typeof body === 'object' ? JSON.stringify(body) : body);
        }
    });
    const notify = (text) => request({ body: { text } });
    return { server, port, address, sent, logs, request, notify };
}

const assertRejected = (res, status, error) => {
    assert.strictEqual(res.status, status);
    assert.deepStrictEqual(res.body, { error });
};

test('escucha solo en 127.0.0.1 y expone la dirección real', async (t) => {
    const { server, port, address } = await setup(t);
    assert.strictEqual(address, '127.0.0.1');
    assert.ok(port > 0);
    assert.strictEqual(server.address().port, port);
});

test('aviso válido: 202, escapa el HTML y llega a cada administrador', async (t) => {
    const { sent, request } = await setup(t);
    const res = await request({
        headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
        body: { text: '<script>& ñ 🚀' },
    });
    assert.strictEqual(res.status, 202);
    assert.deepStrictEqual(res.body, { ok: true });
    await waitFor(() => sent.length === 2);
    assert.deepStrictEqual(sent, ADMINS.map((id) => [id, '&lt;script&gt;&amp; ñ 🚀']));
});

test('con ALERT_CHAT_IDS configurado, solo se envía a los administradores', async (t) => {
    const config = loadConfig({
        BOT_TOKEN: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        ADMIN_IDS: '111,222',
        ALERT_CHAT_IDS: '-1001234',
        URLS: 'https://a.example',
        DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-bot-notify-')),
        NOTIFY_PORT: '8787',
        NOTIFY_TOKEN: TOKEN,
    });
    assert.ok(config.recipients.includes(-1001234));
    const { server, sent, notify } = await setup(t, { adminIds: config.adminIds, token: config.notifyToken });
    assert.strictEqual((await notify('hola')).status, 202);
    await server.close();
    assert.deepStrictEqual(sent.map(([id]) => id), [111, 222]);
});

test('entrega en orden y de uno en uno', async (t) => {
    let active = 0;
    let maxActive = 0;
    const sent = [];
    const { notify } = await setup(t, {
        adminIds: [111],
        send: async (_id, html) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 10));
            active -= 1;
            sent.push(html);
        },
    });
    for (const text of ['1', '2', '3']) assert.strictEqual((await notify(text)).status, 202);
    await waitFor(() => sent.length === 3);
    assert.deepStrictEqual(sent, ['1', '2', '3']);
    assert.strictEqual(maxActive, 1);
});

test('401 sin token, con otro token o con otro esquema', async (t) => {
    const { sent, logs, request } = await setup(t);
    const bad = [undefined, '', 'Bearer', 'Bearer ', 'Bearer otro', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`,
        `Bearer ${TOKEN.toUpperCase()}`, TOKEN, `Basic ${TOKEN}`, `Token ${TOKEN}`];
    for (const Authorization of bad) {
        const res = await request({ headers: { Authorization }, body: { text: 'hola' } });
        assertRejected(res, 401, 'unauthorized');
    }
    assert.deepStrictEqual(sent, []);
    assert.ok(!logs.join('\n').includes(TOKEN));
});

test('404 en otra ruta y 405 con otro método', async (t) => {
    const { sent, request } = await setup(t);
    for (const url of ['/', '/notify/', '/notify?x=1', '/NOTIFY', '//notify']) {
        assertRejected(await request({ url, body: { text: 'hola' } }), 404, 'not found');
    }
    for (const method of ['GET', 'PUT', 'DELETE']) {
        const res = await request({ method });
        assertRejected(res, 405, 'method not allowed');
        assert.strictEqual(res.headers.allow, 'POST');
    }
    assert.deepStrictEqual(sent, []);
});

test('415 si el Content-Type no es application/json', async (t) => {
    const { sent, request } = await setup(t);
    for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonp', 'text/plain; a=application/json']) {
        assertRejected(await request({ headers: { 'Content-Type': type }, body: '{"text":"hola"}' }), 415, 'unsupported media type');
    }
    assert.deepStrictEqual(sent, []);
});

test('413 si el cuerpo pasa de 4096 bytes, con o sin Content-Length', async (t) => {
    const { sent, request } = await setup(t);
    const json = '{"text":"hola"}';
    const exact = json.padEnd(4096);
    const over = json.padEnd(4097);
    assert.strictEqual((await request({ headers: { 'Content-Length': 4096 }, body: exact })).status, 202);
    assert.strictEqual((await request({ body: [exact.slice(0, 3000), exact.slice(3000)] })).status, 202);

    const declared = await request({ headers: { 'Content-Length': 4097 }, body: over });
    assertRejected(declared, 413, 'payload too large');
    assert.strictEqual(declared.headers.connection, 'close');
    const streamed = await request({ body: [over.slice(0, 3000), over.slice(3000)] });
    assertRejected(streamed, 413, 'payload too large');
    await waitFor(() => sent.length === 4); // los dos válidos, a dos administradores
});

test('413 sin esperar al resto del cuerpo, y corta la conexión', async (t) => {
    const { port } = await setup(t);
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    let data = '';
    let closed = false;
    socket.on('data', (c) => { data += c; });
    socket.on('error', () => {});
    socket.on('close', () => { closed = true; });
    socket.write(`POST /notify HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n`
        + 'Content-Type: application/json\r\nContent-Length: 1000000\r\n\r\n{"text":');
    await waitFor(() => closed);
    assert.match(data, /^HTTP\/1\.1 413 /);
    assert.match(data, /\{"error":"payload too large"\}$/);
});

test('400 si el JSON o el texto no son válidos', async (t) => {
    const { sent, request } = await setup(t);
    const bad = ['', '{"text":', 'null', '"hola"', '42', '["hola"]', '[]', '{}', '{"text":null}', '{"text":5}',
        '{"text":["hola"]}', '{"text":""}', '{"text":" \\n\\t "}', JSON.stringify({ text: 'x'.repeat(501) }),
        JSON.stringify({ text: '🚀'.repeat(501) })];
    for (const body of bad) assertRejected(await request({ body }), 400, 'invalid payload');
    assert.deepStrictEqual(sent, []);
});

test('el límite de 500 cuenta caracteres, no unidades UTF-16', async (t) => {
    const { sent, notify } = await setup(t, { adminIds: [111] });
    assert.strictEqual((await notify('x'.repeat(500))).status, 202);
    assert.strictEqual((await notify('🚀'.repeat(500))).status, 202);
    await waitFor(() => sent.length === 2);
});

test('429 con la cola llena; vuelve a aceptar cuando hay hueco', async (t) => {
    const sent = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const { notify } = await setup(t, {
        adminIds: [111],
        maxQueue: 2,
        send: async (_id, html) => { await gate; sent.push(html); },
    });
    assert.strictEqual((await notify('1')).status, 202);
    assert.strictEqual((await notify('2')).status, 202);
    assertRejected(await notify('3'), 429, 'queue full');
    release();
    await waitFor(() => sent.length === 2);
    assert.strictEqual((await notify('4')).status, 202);
    await waitFor(() => sent.length === 3);
    assert.deepStrictEqual(sent, ['1', '2', '4']);
});

test('reintenta los fallos transitorios sin repetir a quien ya lo recibió', async (t) => {
    const calls = [];
    const { logs, notify } = await setup(t, {
        send: async (id) => {
            calls.push(id);
            if (id === 222 && calls.filter((c) => c === 222).length < 3) throw transient();
        },
    });
    await notify('hola');
    await waitFor(() => calls.length === 4);
    assert.deepStrictEqual(calls, [111, 222, 222, 222]);
    assert.strictEqual(logs.filter((l) => l.startsWith('warn')).length, 2);
    assert.strictEqual(logs.filter((l) => l.startsWith('error')).length, 0);
});

test('se rinde tras los reintentos, no reintenta los permanentes y sigue con el resto', async (t) => {
    const calls = [];
    const { logs, notify } = await setup(t, {
        adminIds: [1, 2, 3],
        send: async (id) => {
            calls.push(id);
            if (id === 1) throw permanent();
            if (id === 2) throw transient();
        },
    });
    await notify('hola');
    await waitFor(() => calls.includes(3));
    assert.deepStrictEqual(calls, [1, 2, 2, 2, 3]);
    assert.strictEqual(logs.filter((l) => l.startsWith('error')).length, 2);
    assert.ok(!logs.join('\n').includes(TOKEN));
});

test('corta a los clientes que no terminan la petición', async (t) => {
    const { port } = await setup(t, { requestTimeout: 100 });
    const partials = ['', 'POST /notify HTTP/1.1\r\nHost: x\r\n',
        `POST /notify HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`];
    await Promise.all(partials.map(async (partial) => {
        const socket = net.connect(port, '127.0.0.1');
        t.after(() => socket.destroy());
        let closed = false;
        socket.on('error', () => {});
        socket.on('close', () => { closed = true; });
        socket.resume();
        socket.write(partial);
        await waitFor(() => closed);
    }));
});

test('start() falla si el puerto está ocupado', async (t) => {
    const { port } = await setup(t);
    const other = createNotifyServer({ port, token: TOKEN, adminIds: ADMINS, send: async () => {}, log: {} });
    await assert.rejects(other.start(), { code: 'EADDRINUSE' });
    await other.close();
});

test('close() entrega lo aceptado, deja de escuchar y se puede repetir', async (t) => {
    const sent = [];
    const { server, logs, notify } = await setup(t, {
        adminIds: [111],
        send: async (_id, html) => {
            await new Promise((r) => setTimeout(r, 20));
            sent.push(html);
        },
    });
    await notify('1');
    await notify('2');
    await Promise.all([server.close(), server.close()]);
    assert.deepStrictEqual(sent, ['1', '2']);
    await assert.rejects(notify('3'), { code: 'ECONNREFUSED' });
    assert.deepStrictEqual(logs, []);
});

test('close() rechaza con 503 una petición que termina durante el cierre', async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { server, port, sent, notify } = await setup(t, { closeTimeout: 2000, send: () => gate });
    await notify('1');
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    let data = '';
    socket.on('data', (c) => { data += c; });
    socket.on('error', () => {});
    const body = '{"text":"2"}';
    socket.write(`POST /notify HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n`
        + `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`);
    await new Promise((r) => setTimeout(r, 50));
    const closing = server.close();
    socket.write(body.slice(5));
    await waitFor(() => data.includes('shutting down'));
    assert.match(data, /^HTTP\/1\.1 503 /);
    release();
    await closing;
    assert.deepStrictEqual(sent, []);
});

test('close() cancela la espera entre reintentos y hace un último intento', async (t) => {
    let calls = 0;
    const { server, logs, notify } = await setup(t, {
        adminIds: [111],
        retryDelays: [60000, 60000],
        closeTimeout: 5000,
        send: async () => { calls += 1; throw transient(); },
    });
    await notify('hola');
    await waitFor(() => calls === 1);
    const startedAt = Date.now();
    await server.close();
    assert.ok(Date.now() - startedAt < 2000);
    assert.strictEqual(calls, 2);
    assert.match(logs.at(-1), /^error .*no entregada/);
});

test('close() no espera indefinidamente a un envío colgado', async (t) => {
    const { server, logs, notify } = await setup(t, { closeTimeout: 50, send: () => new Promise(() => {}) });
    await notify('1');
    await notify('2');
    const startedAt = Date.now();
    await server.close();
    assert.ok(Date.now() - startedAt < 2000);
    assert.match(logs.at(-1), /^warn .*2 notificación\(es\)/);
});

test('close() sin haber arrancado no se bloquea', async () => {
    await createNotifyServer({ port: 0, token: TOKEN, adminIds: ADMINS, send: async () => {}, log: {} }).close();
});

test('oculta el token de Telegram en el log si un error incluye la URL completa', async (t) => {
    const leaked = '123456:ABCDEF_secret_bot_token_1234567890';
    const { logs, notify } = await setup(t, {
        adminIds: [111],
        retryDelays: [1],
        send: async () => {
            throw new Error(`invalid json response body at https://api.telegram.org/bot${leaked}/sendMessage`);
        },
    });
    await notify('hola');
    await waitFor(() => logs.some((l) => l.startsWith('error ')));
    const all = logs.join('\n');
    assert.ok(!all.includes(leaked), 'el token no debe aparecer en el log');
    assert.match(all, /\/bot<oculto>\/sendMessage/);
});

test('400 si el cuerpo contiene bytes UTF-8 inválidos', async (t) => {
    const { sent, port } = await setup(t);
    const body = Buffer.concat([Buffer.from('{"text":"hola '), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]);
    const res = await new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/notify',
            method: 'POST',
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                'Content-Type': 'application/json',
                'Content-Length': body.length,
            },
        }, (r) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end(body);
    });
    assertRejected(res, 400, 'invalid payload');
    assert.deepStrictEqual(sent, []);
});
