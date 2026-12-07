const test = require('node:test');
const assert = require('node:assert');
const { createMonitor } = require('../src/monitor');

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const OK = { ok: true, status: 200, error: null, ms: 10 };
const DOWN = { ok: false, status: 503, error: 'HTTP 503', ms: 10 };
const A = 'https://a.example';
const DAY = 24 * 3600 * 1000;

/** Monta un monitor con dependencias falsas controlables desde el test. */
function setup({ urls = [A], initial = {}, failThreshold = 2, recipients = [1], tlsWarnDays = [], certs = null } = {}) {
    const h = {
        results: {},
        sent: [], // textos (destinatario 1)
        sentBy: {}, // chatId -> textos
        notifyFails: false, // true, o un Set de chats que fallan
        permanentFail: new Set(),
        saveFails: false,
        saved: null,
        certCalls: 0,
        t: Date.parse('2026-01-01T00:00:00Z'),
    };
    const store = {
        file: 'mem',
        load: () => JSON.parse(JSON.stringify(initial)),
        save: (data) => {
            if (h.saveFails) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            h.saved = JSON.parse(JSON.stringify(data));
        },
    };
    h.make = (overrides = {}) => createMonitor({
        targets: urls.map((url) => ({ url })),
        recipients,
        failThreshold,
        tlsWarnDays,
        log: silent,
        now: () => h.t,
        check: async (target) => h.results[target.url],
        getCertificate: certs && (async (url) => {
            h.certCalls += 1;
            const c = certs[url];
            if (c instanceof Error) throw c;
            return c;
        }),
        notify: async (chatId, text) => {
            if (h.permanentFail.has(chatId)) throw Object.assign(new Error('Forbidden'), { permanent: true, chatProblem: true });
            if (h.notifyFails === true || (h.notifyFails instanceof Set && h.notifyFails.has(chatId))) throw new Error('telegram caído');
            (h.sentBy[chatId] ||= []).push(text);
            if (chatId === recipients[0]) h.sent.push(text);
        },
        store,
        ...overrides,
    });
    h.monitor = h.make();
    return h;
}

test('un fallo aislado no alerta; el umbral sí', async () => {
    const h = setup({ initial: { [A]: true } });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0);
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /OFFLINE/);
    assert.match(h.sent[0], /HTTP 503/);
});

test('un fallo seguido de recuperación no genera ninguna alerta', async () => {
    const h = setup({ initial: { [A]: true } });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    h.results[A] = OK;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0);
});

test('caída desde la primera comprobación sí se avisa', async () => {
    const h = setup();
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /primera comprobación/);
});

test('online en la primera comprobación no avisa', async () => {
    const h = setup();
    await h.monitor.init();
    h.results[A] = OK;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0);
    assert.strictEqual(h.saved[A].up, true);
});

test('si Telegram falla, la alerta se reintenta en el siguiente ciclo', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    await h.monitor.init();
    h.results[A] = DOWN;
    h.notifyFails = true;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0);
    assert.strictEqual(h.saved[A].pending.length, 1, 'la alerta pendiente se persiste');
    h.notifyFails = false;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /OFFLINE/);
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'no se repite');
});

test('la recuperación indica cuánto duró la caída', async () => {
    const h = setup({ initial: { [A]: true } });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle(); // empieza a fallar aquí
    h.t += 60000;
    await h.monitor.runCycle(); // confirmada
    h.t += 4 * 60000;
    h.results[A] = OK;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 2);
    assert.match(h.sent[1], /ONLINE/);
    assert.match(h.sent[1], /5 min 0 s/);
});

test('caída sin notificar + recuperación: llegan las dos, en orden y con la duración', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    await h.monitor.init();
    h.notifyFails = true;
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    h.t += 120000;
    h.results[A] = OK;
    await h.monitor.runCycle();
    h.notifyFails = false;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 2);
    assert.match(h.sent[0], /OFFLINE[\s\S]*Detectado hace 2 min/);
    assert.match(h.sent[1], /ONLINE[\s\S]*Caída durante: 2 min/);
});

test('si no se puede guardar, las alertas siguen y se avisa una sola vez', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    h.saveFails = true;
    await h.monitor.init();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /No puedo guardar/);
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    await h.monitor.runCycle();
    h.results[A] = OK;
    await h.monitor.runCycle();
    assert.deepStrictEqual(h.sent.map((m) => m.split('\n')[0]), [
        h.sent[0].split('\n')[0], '🔴 <b>OFFLINE</b>', '🟢 <b>ONLINE</b>',
    ]);
});

test('migra el formato antiguo y elimina URLs que ya no están', async () => {
    const B = 'https://b.example';
    const h = setup({ urls: [A, B], initial: { [A]: false, [B]: true, 'https://old.example': true } });
    await h.monitor.init();
    assert.deepStrictEqual(Object.keys(h.saved), [A, B]);
    // Un `false` antiguo puede no haberse avisado nunca: se trata como desconocido.
    assert.strictEqual(h.saved[A].up, null);
    assert.strictEqual(h.saved[B].up, true);
    h.results[A] = DOWN;
    h.results[B] = OK;
    await h.monitor.runCycle();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /OFFLINE[\s\S]*a\.example[\s\S]*primera comprobación/);
});

test('los fallos sin confirmar no se acumulan a través de un reinicio', async () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const h = setup({ initial: { [A]: { up: true, since: '2025-12-31T00:00:00Z', fails: 1, failingSince: '2026-01-01T00:00:00Z' } } });
    h.t = t0 + 8 * 3600000;
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0, 'un solo fallo tras reiniciar no basta');
});

test('una recuperación sin enviar no se pierde si vuelve a caer', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle(); // OFFLINE enviado
    h.notifyFails = true;
    h.t += 3600000;
    h.results[A] = OK;
    await h.monitor.runCycle(); // ONLINE pendiente
    h.t += 120000;
    h.results[A] = DOWN;
    await h.monitor.runCycle(); // OFFLINE pendiente
    h.notifyFails = false;
    await h.monitor.runCycle();
    assert.deepStrictEqual(h.sent.map((m) => m.split('\n')[0]), ['🔴 <b>OFFLINE</b>', '🟢 <b>ONLINE</b>', '🔴 <b>OFFLINE</b>']);
    assert.match(h.sent[1], /Caída durante: 1 h 0 min/);
    assert.match(h.sent[1], /Detectado hace 2 min/, 'las alertas con retraso indican cuándo pasó');
});

test('el aviso de disco se reintenta hasta que llega', async () => {
    const h = setup({ initial: { [A]: true } });
    h.saveFails = true;
    h.notifyFails = true;
    await h.monitor.init();
    h.results[A] = OK;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0);
    h.notifyFails = false;
    await h.monitor.runCycle();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /No puedo guardar/);
});

test('las alertas pendientes se guardan antes de esperar a Telegram', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    let release;
    let savedDuringSend = null;
    h.monitor = h.make({
        check: async () => DOWN,
        notify: () => {
            savedDuringSend = JSON.parse(JSON.stringify(h.saved));
            return new Promise((r) => { release = r; });
        },
    });
    await h.monitor.init();
    const cycle = h.monitor.runCycle();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(savedDuringSend[A].pending.length, 1);
    assert.ok(h.monitor.oldestPendingAge() >= 0);
    release();
    await cycle;
    assert.strictEqual(h.saved[A].pending.length, 0);
});

test('ciclos simultáneos comparten la misma ejecución', async () => {
    const h = setup();
    let calls = 0;
    h.monitor = h.make({ check: async () => { calls += 1; return OK; } });
    await h.monitor.init();
    const [p1, p2] = [h.monitor.runCycle(), h.monitor.runCycle()];
    assert.strictEqual(p1, p2);
    await p1;
    assert.strictEqual(calls, 1);
});

test('las URLs se comprueban en paralelo', async () => {
    const h = setup({ urls: [A, 'https://b.example', 'https://c.example'] });
    let active = 0;
    let maxActive = 0;
    h.monitor = h.make({
        check: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 20));
            active -= 1;
            return OK;
        },
    });
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(maxActive, 3);
});

test('escapa la URL en el mensaje HTML', async () => {
    const url = 'https://a.example/?a=1&b=<x>';
    const h = setup({ urls: [url], failThreshold: 1 });
    await h.monitor.init();
    h.results[url] = DOWN;
    await h.monitor.runCycle();
    assert.match(h.sent[0], /a=1&amp;b=&lt;x&gt;/);
});

test('el nombre del monitor aparece en la alerta', async () => {
    const h = setup({ failThreshold: 1 });
    h.monitor = h.make({ targets: [{ url: A, name: 'Web <principal>' }] });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.match(h.sent[0], /<b>Web &lt;principal&gt;<\/b> · <code>https:\/\/a\.example<\/code>/);
});

test('varios destinatarios: todos reciben la alerta', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1, recipients: [1, 2, -100] });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.deepStrictEqual(Object.keys(h.sentBy).map(Number).sort(), [-100, 1, 2]);
});

test('un chat con error permanente no bloquea a los demás ni se reintenta', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1, recipients: [1, 2] });
    h.permanentFail.add(1);
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.sentBy[2].length, 1);
    assert.strictEqual(h.saved[A].pending.length, 0);
});

test('un fallo transitorio solo reintenta los chats que faltan', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1, recipients: [1, 2] });
    await h.monitor.init();
    h.notifyFails = new Set([2]);
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.sentBy[1].length, 1);
    assert.deepStrictEqual(h.saved[A].pending[0].sentTo, [1]);
    h.notifyFails = false;
    await h.monitor.runCycle();
    assert.strictEqual(h.sentBy[1].length, 1, 'el chat 1 no lo recibe dos veces');
    assert.strictEqual(h.sentBy[2].length, 1);
});

test('setTargets añade y quita monitores conservando el estado de los demás', async () => {
    const B = 'https://b.example';
    const h = setup({ initial: { [A]: true } });
    await h.monitor.init();
    await h.monitor.setTargets([{ url: A }, { url: B }]);
    assert.deepStrictEqual(Object.keys(h.saved), [A, B]);
    assert.strictEqual(h.saved[A].up, true);
    assert.strictEqual(h.saved[B].up, null);
    await h.monitor.setTargets([{ url: B }]);
    assert.deepStrictEqual(Object.keys(h.saved), [B]);
    assert.deepStrictEqual(h.monitor.getTargets().map((t) => t.url), [B]);
});

test('setTargets se aplica al momento y el ciclo en curso ignora las URLs quitadas', async () => {
    const B = 'https://b.example';
    const h = setup({ urls: [A, B], initial: { [A]: true, [B]: true }, failThreshold: 1 });
    let release;
    h.monitor = h.make({ check: (target) => (target.url === A ? new Promise((r) => { release = () => r(DOWN); }) : Promise.resolve(OK)) });
    await h.monitor.init();
    const cycle = h.monitor.runCycle();
    await new Promise((r) => setTimeout(r, 10));
    const { droppedAlerts } = await h.monitor.setTargets([{ url: B }]);
    assert.strictEqual(droppedAlerts, 0);
    assert.deepStrictEqual(h.monitor.getTargets().map((t) => t.url), [B]);
    release();
    await cycle;
    assert.strictEqual(h.sent.length, 0, 'no avisa de una URL ya quitada');
    assert.deepStrictEqual(Object.keys(h.saved), [B]);
});

test('una URL añadida durante un ciclo se comprueba en el siguiente, no en el que ya estaba en marcha', async () => {
    const B = 'https://b.example';
    const h = setup({ initial: { [A]: true } });
    let release = null;
    h.monitor = h.make({
        check: (target) => (target.url === A && !release ? new Promise((r) => { release = () => r(OK); }) : Promise.resolve(OK)),
    });
    await h.monitor.init();
    const cycle = h.monitor.runCycle();
    await new Promise((r) => setTimeout(r, 10));
    await h.monitor.setTargets([{ url: A }, { url: B }]);
    release();
    await cycle;
    const entryOf = (url) => h.monitor.snapshot().find((s) => s.url === url).entry;
    assert.strictEqual(entryOf(B).last, null, 'el ciclo en curso no la incluía');
    await h.monitor.idle();
    await h.monitor.runCycle();
    assert.strictEqual(entryOf(B).last.ok, true);
});

test('setTargets informa de las alertas sin entregar que se descartan', async () => {
    const B = 'https://b.example';
    const h = setup({ urls: [A, B], initial: { [A]: true, [B]: true }, failThreshold: 1 });
    h.notifyFails = true;
    await h.monitor.init();
    h.results[A] = DOWN;
    h.results[B] = OK;
    await h.monitor.runCycle();
    const { droppedAlerts } = await h.monitor.setTargets([{ url: B }]);
    assert.strictEqual(droppedAlerts, 1);
});

test('si la alerta no llega a ningún chat por errores permanentes, se conserva y se reintenta', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1, recipients: [1, 2] });
    h.permanentFail.add(1);
    h.permanentFail.add(2);
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.saved[A].pending.length, 1);
    h.permanentFail.delete(2); // p. ej. vuelven a añadir el bot al grupo
    await h.monitor.runCycle();
    assert.strictEqual(h.sentBy[2].length, 1);
    assert.strictEqual(h.saved[A].pending.length, 0);
});

test('un error del propio mensaje (no del chat) no deja la cola atascada', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1 });
    h.monitor = h.make({
        notify: async () => { throw Object.assign(new Error("can't parse entities"), { permanent: true, chatProblem: false }); },
    });
    await h.monitor.init();
    h.results[A] = DOWN;
    await h.monitor.runCycle();
    assert.strictEqual(h.saved[A].pending.length, 0);
});

test('el aviso de disco no se repite a quien ya lo recibió', async () => {
    const h = setup({ initial: { [A]: true }, recipients: [1, 2] });
    h.saveFails = true;
    h.notifyFails = new Set([2]);
    h.results[A] = OK;
    await h.monitor.init();
    assert.strictEqual(h.sentBy[1].length, 1);
    h.notifyFails = false;
    await h.monitor.runCycle();
    await h.monitor.runCycle();
    assert.strictEqual(h.sentBy[1].length, 1);
    assert.strictEqual(h.sentBy[2].length, 1);
});

test('las caídas se envían sin esperar a la revisión de certificados', async () => {
    const h = setup({ initial: { [A]: true }, failThreshold: 1, tlsWarnDays: [14], certs: {} });
    let release;
    h.monitor = h.make({ getCertificate: () => new Promise((r) => { release = r; }) });
    await h.monitor.init();
    h.results[A] = DOWN;
    const cycle = h.monitor.runCycle();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /OFFLINE/);
    release({ validTo: new Date(h.t + 60 * DAY).toISOString() });
    await cycle;
});

test('TLS: avisa al cruzar cada umbral una sola vez y al renovarse', async () => {
    const h = setup({ initial: { [A]: true }, tlsWarnDays: [14, 3], certs: {} });
    const certs = {};
    h.monitor = h.make({ getCertificate: async (url) => { h.certCalls += 1; return certs[url]; } });
    const expires = h.t + 20 * DAY + 3600000;
    certs[A] = { validTo: new Date(expires).toISOString(), issuer: 'Let\'s Encrypt' };
    h.results[A] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 0, '20 días: sin aviso');
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 1, 'solo se consulta una vez al día');

    h.t = expires - 10 * DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1);
    assert.match(h.sent[0], /a punto de caducar[\s\S]*en 10 día\(s\)[\s\S]*Let's Encrypt/);

    h.t += DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'mismo umbral: no se repite');

    h.t = expires - 2 * DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 2, 'umbral de 3 días');

    certs[A] = { validTo: new Date(expires + 90 * DAY).toISOString() };
    h.t += DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 3);
    assert.match(h.sent[2], /renovado/);
});

test('TLS: certificado caducado, URLs http ignoradas y reintento a la hora si falla', async () => {
    const H = 'http://plain.example';
    const certs = {};
    const h = setup({ urls: [A, H], tlsWarnDays: [14], certs });
    certs[A] = new Error('ECONNREFUSED');
    h.results[A] = OK;
    h.results[H] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 1, 'la URL http no se consulta');
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 1, 'no se reintenta enseguida');
    h.t += 3600000;
    certs[A] = { validTo: new Date(h.t - DAY).toISOString() };
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 2);
    assert.match(h.sent[0], /caducado/);
});

test('TLS: los avisos se fusionan y, con la cola llena, se descartan antes que las caídas', async () => {
    const certs = {};
    const h = setup({ initial: { [A]: true }, failThreshold: 1, tlsWarnDays: [14, 3], certs });
    const expires = h.t + 10 * DAY + 3600000;
    certs[A] = { validTo: new Date(expires).toISOString() };
    h.results[A] = OK;
    h.notifyFails = true;
    await h.monitor.init();
    await h.monitor.runCycle();
    h.t = expires - 2 * DAY;
    await h.monitor.runCycle();
    assert.deepStrictEqual(h.saved[A].pending.map((e) => e.type), ['tls'], 'solo queda el aviso más reciente');
    assert.strictEqual(h.saved[A].pending[0].daysLeft, 2);
    for (let i = 0; i < 5; i += 1) {
        h.results[A] = i % 2 ? OK : DOWN;
        await h.monitor.runCycle();
    }
    assert.deepStrictEqual(h.saved[A].pending.map((e) => e.type), ['down', 'up', 'down', 'up', 'down']);
});

test('TLS: un certificado que caduca antes no es una renovación; uno nuevo de vida corta no avisa enseguida', async () => {
    const certs = {};
    const h = setup({ initial: { [A]: true }, tlsWarnDays: [14, 3], certs });
    const expires = h.t + 10 * DAY + 3600000;
    certs[A] = { validTo: new Date(expires).toISOString() };
    h.results[A] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'aviso de 14 días');

    // Otro servidor del balanceador con un certificado algo más antiguo.
    certs[A] = { validTo: new Date(expires - DAY).toISOString() };
    h.t += DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'no es una renovación ni cruza otro umbral');

    // Renovado con un certificado de 9 días: sigue dentro del umbral de 14, ya avisado.
    h.t += DAY;
    certs[A] = { validTo: new Date(h.t + 9 * DAY + 3600000).toISOString() };
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'ni renovado ni aviso repetido de 14 días');

    h.t += 6 * DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 2, 'sí avisa al cruzar el umbral de 3 días');
    assert.match(h.sent[1], /a punto de caducar/);

    // Ahora sí se renueva a tiempo (sale del umbral de 3 días): se avisa de la renovación.
    certs[A] = { validTo: new Date(h.t + 9 * DAY).toISOString() };
    h.t += DAY;
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 3);
    assert.match(h.sent[2], /renovado/);
});

test('TLS: certificados de vida corta renovados a tiempo no generan avisos en cada renovación', async () => {
    const certs = {};
    const h = setup({ initial: { [A]: true }, tlsWarnDays: [14, 3], certs });
    h.results[A] = OK;
    certs[A] = { validTo: new Date(h.t + 9 * DAY + 3600000).toISOString() };
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 1, 'el primero sí se avisa (dentro de 14 días)');
    for (let i = 1; i <= 4; i += 1) {
        h.t += 5 * DAY; // se renueva cada 5 días, con 9 días de validez
        certs[A] = { validTo: new Date(h.t + 9 * DAY + 3600000).toISOString() };
        await h.monitor.runCycle();
    }
    assert.strictEqual(h.sent.length, 1, 'las renovaciones dentro del mismo umbral no avisan');
});

test('TLS: dos servidores con certificados distintos no alternan avisos cada día', async () => {
    const certs = {};
    const h = setup({ initial: { [A]: true }, tlsWarnDays: [14, 3], certs });
    h.results[A] = OK;
    const OLD = new Date(h.t + 10 * DAY + 3600000).toISOString();
    const NEW = new Date(h.t + 80 * DAY).toISOString();
    await h.monitor.init();
    for (let day = 0; day < 6; day += 1) {
        certs[A] = { validTo: day % 2 ? NEW : OLD };
        await h.monitor.runCycle();
        h.t += DAY;
    }
    assert.deepStrictEqual(h.sent.map((m) => (/renovado/.test(m) ? 'renovado' : 'caduca')), ['caduca', 'renovado']);
    // El servidor que sigue con el certificado viejo sí avisa al cruzar el siguiente umbral.
    h.t = Date.parse(OLD) - 2 * DAY;
    certs[A] = { validTo: OLD };
    await h.monitor.runCycle();
    assert.strictEqual(h.sent.length, 3);
    assert.match(h.sent[2], /a punto de caducar/);
});

test('TLS: migra el estado del formato anterior sin repetir el aviso', async () => {
    const validTo = new Date(Date.parse('2026-01-01T00:00:00Z') + 10 * DAY).toISOString();
    const certs = { [A]: { validTo } };
    const h = setup({
        initial: { [A]: { up: true, pending: [], tls: { validTo, warnedLevel: 14, checkedAt: '2025-12-30T00:00:00Z' } } },
        tlsWarnDays: [14, 3],
        certs,
    });
    h.results[A] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 1);
    assert.strictEqual(h.sent.length, 0);
});

test('TLS: un fallo al leer el certificado se registra una vez y se guarda para /status', async () => {
    const certs = { [A]: new Error('ECONNREFUSED') };
    const warns = [];
    const h = setup({ initial: { [A]: true }, tlsWarnDays: [14], certs });
    h.monitor = h.make({ log: { ...silent, warn: (m) => warns.push(m) } });
    h.results[A] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.saved[A].tls.lastError, 'ECONNREFUSED');
    h.t += 3600000;
    await h.monitor.runCycle();
    assert.strictEqual(warns.filter((w) => /TLS/.test(w)).length, 1, 'solo se avisa en el log la primera vez');
    certs[A] = { validTo: new Date(h.t + 60 * DAY).toISOString() };
    h.t += 3600000;
    await h.monitor.runCycle();
    assert.strictEqual(h.saved[A].tls.lastError, null);
});

test('TLS desactivado con tlsWarnDays vacío', async () => {
    const h = setup({ tlsWarnDays: [], certs: { [A]: { validTo: '2026-01-02T00:00:00Z' } } });
    h.results[A] = OK;
    await h.monitor.init();
    await h.monitor.runCycle();
    assert.strictEqual(h.certCalls, 0);
});
