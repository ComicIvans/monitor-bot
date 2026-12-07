const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createBot, isChatProblem } = require('../src/bot');

const ADMIN = 111;
const TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

/** API de Telegram falsa: entrega los updates encolados y registra las llamadas. */
function fakeTelegram() {
    const calls = [];
    let queue = [];
    let nextId = 1;
    const failNext = new Set();
    const hang = new Set();
    const delay = new Map(); // método -> ms antes de responder
    const flags = { down: false, polls: 0 };
    const server = http.createServer((req, res) => {
        if (flags.down) return req.socket.destroy(); // simula Telegram inalcanzable
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const method = req.url.split('/').pop();
            const params = body ? JSON.parse(body) : {};
            const reply = (result) => res.end(JSON.stringify({ ok: true, result }));
            if (method !== 'getUpdates') calls.push({ method, params });
            else flags.polls += 1;
            if (hang.has(method)) return undefined; // nunca responde
            if (failNext.has(method)) {
                failNext.delete(method);
                res.statusCode = 400;
                return res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: simulated' }));
            }
            const respond = () => {
                switch (method) {
                    case 'getMe': return reply({ id: 1, is_bot: true, first_name: 'Bot', username: 'test_bot' });
                    case 'getUpdates': {
                        const updates = queue;
                        queue = [];
                        return setTimeout(() => reply(updates), updates.length ? 0 : 50);
                    }
                    case 'sendMessage': return reply({ message_id: nextId++, chat: { id: params.chat_id }, text: params.text });
                    case 'editMessageText': return reply({ message_id: params.message_id, text: params.text });
                    default: return reply(true);
                }
            };
            return delay.has(method) ? setTimeout(respond, delay.get(method)) : respond();
        });
    });
    let updateId = 1;
    const push = ({ from, chatType = 'private', text }) => {
        queue.push({
            update_id: updateId++,
            message: {
                message_id: 1000 + updateId,
                date: 0,
                from: { id: from, is_bot: false, first_name: 'X' },
                chat: { id: chatType === 'private' ? from : -100, type: chatType },
                text,
                entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : [],
            },
        });
    };
    return { server, calls, push, failNext, hang, delay, flags };
}

const waitFor = async (fn, ms = 3000) => {
    const start = Date.now();
    while (!fn()) {
        if (Date.now() - start > ms) throw new Error('timeout esperando condición');
        await new Promise((r) => setTimeout(r, 20));
    }
};

test('bot de Telegram', async (t) => {
    const tg = fakeTelegram();
    await new Promise((r) => tg.server.listen(0, '127.0.0.1', r));
    const apiRoot = `http://127.0.0.1:${tg.server.address().port}`;

    const ADMIN2 = 222;
    let targets = [{ url: 'https://a.example', method: 'GET' }];
    const removeRefs = [];
    const entry = { up: true, fails: 0, last: { ok: true, status: 200, ms: 7 } };
    const cycleLog = [];
    const monitor = {
        idle: async () => { cycleLog.push('idle'); },
        runCycle: async () => { cycleLog.push('run'); },
        snapshot: () => targets.map((target) => ({ target, url: target.url, entry })),
    };
    const controller = {
        source: () => 'URLS',
        add: async (input) => {
            if (input.url === 'https://dup.example') throw Object.assign(new Error('esa URL ya se está monitorizando'), { userError: true });
            const target = { url: input.url, name: input.name || null, method: 'GET' };
            targets = [...targets, target];
            return { target, createdFile: true };
        },
        remove: async (ref) => {
            removeRefs.push(ref);
            const i = /^\d+$/.test(ref) ? Number(ref) - 1 : targets.findIndex((t) => t.url === ref);
            if (i < 0 || i >= targets.length) throw Object.assign(new Error('no encuentro ese monitor'), { userError: true });
            const [target] = targets.splice(i, 1);
            return { target, createdFile: false, droppedAlerts: 1 };
        },
    };
    const errors = [];
    const log = { ...silent, error: (...a) => errors.push(a.join(' ')) };
    const telegram = createBot({
        token: TOKEN, adminIds: [ADMIN, ADMIN2], log, getMonitor: () => monitor, getTargetsController: () => controller, telegramOptions: { apiRoot }, retryDelay: 50, sendTimeout: 300,
    });
    telegram.start();
    t.after(() => {
        telegram.stop('test');
        tg.server.closeAllConnections();
        tg.server.close();
    });

    await waitFor(() => tg.calls.some((c) => c.method === 'setMyCommands'));

    await t.test('ignora a otros usuarios y al admin en grupos', async () => {
        tg.push({ from: 999, text: '/status' });
        tg.push({ from: ADMIN, chatType: 'group', text: '/status' });
        tg.push({ from: ADMIN, text: '/start' });
        tg.push({ from: ADMIN2, text: '/help' });
        await waitFor(() => tg.calls.filter((c) => c.method === 'sendMessage').length >= 2);
        await new Promise((r) => setTimeout(r, 100));
        const sends = tg.calls.filter((c) => c.method === 'sendMessage');
        assert.deepStrictEqual(sends.map((c) => c.params.chat_id), [ADMIN, ADMIN2]);
        assert.match(sends[0].params.text, /\/add/);
    });

    await t.test('setMyCommands registra todos los comandos', () => {
        const cmds = tg.calls.find((c) => c.method === 'setMyCommands').params.commands.map((c) => c.command);
        assert.deepStrictEqual(cmds, ['status', 'list', 'add', 'remove', 'help']);
    });

    await t.test('/status edita el mensaje con el informe en HTML', async () => {
        tg.push({ from: ADMIN, text: '/status' });
        await waitFor(() => tg.calls.some((c) => c.method === 'editMessageText'));
        const edit = tg.calls.find((c) => c.method === 'editMessageText');
        assert.strictEqual(edit.params.parse_mode, 'HTML');
        assert.match(edit.params.text, /HTTP 200 en 7 ms/);
    });

    await t.test('un error en un handler no detiene el polling', async () => {
        const launches = () => tg.calls.filter((c) => c.method === 'deleteWebhook').length;
        const launchesBefore = launches();
        tg.failNext.add('sendMessage'); // el ctx.reply de /start fallará
        tg.push({ from: ADMIN, text: '/start' });
        await waitFor(() => errors.some((e) => /Error procesando update/.test(e)));
        assert.strictEqual(launches(), launchesBefore, 'el polling no se ha relanzado: el error lo captura bot.catch');
        const before = tg.calls.filter((c) => c.method === 'sendMessage').length;
        tg.push({ from: ADMIN, text: '/start' });
        await waitFor(() => tg.calls.filter((c) => c.method === 'sendMessage').length > before);
    });

    await t.test('/add, /list y /remove', async () => {
        const lastText = () => tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').pop().params.text;
        const count = () => tg.calls.length;
        let n = count();
        cycleLog.length = 0;
        tg.push({ from: ADMIN, text: '/add https://b.example Mi web' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'editMessageText'));
        assert.match(lastText(), /Añadido[\s\S]*<b>Mi web<\/b>/);
        assert.match(tg.calls.slice(n).find((c) => c.method === 'sendMessage').params.text, /He creado monitors\.json/);
        assert.deepStrictEqual(cycleLog, ['idle', 'run'], 'espera al ciclo en curso antes de comprobar');

        n = count();
        tg.push({ from: ADMIN, text: '/list' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /Monitores \(2\)[\s\S]*2\. 🟢 <b>Mi web<\/b>[\s\S]*Origen: URLS/);

        n = count();
        tg.push({ from: ADMIN, text: '/add https://dup.example' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /No se pudo añadir: esa URL ya se está monitorizando/);

        n = count();
        tg.push({ from: ADMIN, text: '/add' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /Uso: \/add/);

        // Otro administrador quita el nº 1 después de este /list: "/remove 2" debe seguir
        // refiriéndose a lo que este chat vio (Mi web), no al nº 2 de la lista nueva.
        targets.splice(0, 1);
        n = count();
        tg.push({ from: ADMIN, text: '/remove 2' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /Eliminado <b>Mi web<\/b>/);
        assert.match(lastText(), /descartado 1 alerta/);
        assert.strictEqual(removeRefs.pop(), 'https://b.example');

        n = count();
        tg.push({ from: ADMIN, text: '/remove 5' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /los números van del 1 al 2/);

        // Sin /list previo en ese chat, el número se pasa tal cual.
        n = count();
        tg.push({ from: ADMIN2, text: '/remove 9' });
        await waitFor(() => tg.calls.slice(n).some((c) => c.method === 'sendMessage'));
        assert.match(lastText(), /No se pudo eliminar: no encuentro ese monitor/);
        assert.strictEqual(removeRefs.pop(), '9');
    });

    await t.test('send() usa HTML y explica errores de chat', async () => {
        await telegram.send(ADMIN, '<b>hola</b>');
        const last = tg.calls.filter((c) => c.method === 'sendMessage').pop();
        assert.strictEqual(last.params.parse_mode, 'HTML');
        tg.failNext.add('sendMessage');
        await assert.rejects(telegram.send(ADMIN, 'x'), (err) => {
            assert.match(err.message, /simulated/);
            assert.strictEqual(err.permanent, true, 'un 400 es permanente');
            assert.strictEqual(err.chatProblem, false, 'pero es un problema del mensaje, no del chat');
            return true;
        });
    });

    await t.test('distingue los errores del chat de los del mensaje', () => {
        const tgErr = (code, description, parameters) => Object.assign(new Error(`${code}: ${description}`),
            { response: { error_code: code, description, parameters } });
        assert.strictEqual(isChatProblem(tgErr(403, 'Forbidden: bot was blocked by the user')), true);
        assert.strictEqual(isChatProblem(tgErr(400, 'Bad Request: chat not found')), true);
        assert.strictEqual(isChatProblem(tgErr(400, 'Bad Request: group chat was upgraded to a supergroup chat', { migrate_to_chat_id: -1001 })), true);
        assert.strictEqual(isChatProblem(tgErr(400, "Bad Request: can't parse entities")), false);
        assert.strictEqual(isChatProblem(tgErr(429, 'Too Many Requests')), false);
    });

    await t.test('send() no se queda colgado si Telegram no responde', async () => {
        tg.hang.add('sendMessage');
        const start = Date.now();
        await assert.rejects(telegram.send(ADMIN, 'x'), (err) => !err.permanent);
        assert.ok(Date.now() - start < 2000, `tardó ${Date.now() - start} ms`);
        tg.hang.delete('sendMessage');
    });
});

test('si Telegram no responde al arrancar, se reintenta', async (t) => {
    // La API falsa corta todas las conexiones al principio y luego "vuelve".
    const tg = fakeTelegram();
    tg.flags.down = true;
    await new Promise((r) => tg.server.listen(0, '127.0.0.1', r));
    const errors = [];
    const log = { ...silent, error: (...a) => errors.push(a.join(' ')) };
    const telegram = createBot({ token: TOKEN, adminIds: [ADMIN], log, getMonitor: () => null, getTargetsController: () => null, telegramOptions: { apiRoot: `http://127.0.0.1:${tg.server.address().port}` }, retryDelay: 50 });
    telegram.start();
    t.after(() => {
        telegram.stop('test');
        tg.server.closeAllConnections();
        tg.server.close();
    });
    await waitFor(() => errors.some((e) => /Telegram no responde/.test(e)));
    tg.flags.down = false;
    await waitFor(() => tg.calls.some((c) => c.method === 'setMyCommands'), 5000);
});

test('stop() durante el arranque no deja el polling en marcha', async (t) => {
    const tg = fakeTelegram();
    tg.delay.set('deleteWebhook', 200); // hueco entre onLaunch y el inicio del polling
    await new Promise((r) => tg.server.listen(0, '127.0.0.1', r));
    const telegram = createBot({ token: TOKEN, adminIds: [ADMIN], log: silent, getMonitor: () => null, getTargetsController: () => null, telegramOptions: { apiRoot: `http://127.0.0.1:${tg.server.address().port}` }, retryDelay: 50 });
    t.after(() => {
        tg.server.closeAllConnections();
        tg.server.close();
    });
    const polling = telegram.start();
    await waitFor(() => tg.calls.some((c) => c.method === 'deleteWebhook'));
    telegram.stop('test');
    await polling; // termina en vez de quedarse haciendo polling
    assert.strictEqual(tg.flags.polls, 0);
});
