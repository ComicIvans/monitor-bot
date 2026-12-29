const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');

const TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-bot-cfg-'));
const base = () => ({ BOT_TOKEN: TOKEN, ADMIN_ID: '123456789', URLS: 'https://a.example,https://b.example/health', DATA_DIR: tmpDir() });
const urls = (c) => c.targets.map((t) => t.url);

test('crea la carpeta de datos si no existe', () => {
    const dir = path.join(tmpDir(), 'nueva', 'data');
    const c = loadConfig({ ...base(), DATA_DIR: dir });
    assert.ok(fs.statSync(dir).isDirectory());
    assert.strictEqual(c.dbFile, path.join(dir, 'monitor_db.json'));
});

test('configuración válida con valores por defecto', () => {
    const env = base();
    const c = loadConfig(env);
    assert.deepStrictEqual(urls(c), ['https://a.example', 'https://b.example/health']);
    assert.deepStrictEqual(c.adminIds, [123456789]);
    assert.deepStrictEqual(c.recipients, [123456789]);
    assert.strictEqual(c.interval, 60000);
    assert.strictEqual(c.timeout, 10000);
    assert.strictEqual(c.failThreshold, 2);
    assert.deepStrictEqual(c.tlsWarnDays, [14, 3]);
    assert.strictEqual(c.verbose, false);
    assert.strictEqual(c.heartbeatUrl, null);
    assert.strictEqual(c.targetsSource, 'URLS');
    assert.strictEqual(c.dbFile, path.join(env.DATA_DIR, 'monitor_db.json'));
});

test('recorta espacios e ignora URLs duplicadas (también equivalentes)', () => {
    const c = loadConfig({ ...base(), URLS: ' https://a.example , https://a.example,, https://c.example ' });
    assert.deepStrictEqual(urls(c), ['https://a.example', 'https://c.example']);
    const d = loadConfig({ ...base(), URLS: 'https://a.example,https://A.example/,https://a.example:443' });
    assert.deepStrictEqual(urls(d), ['https://a.example']);
});

test('acumula todos los errores en un único mensaje', () => {
    assert.throws(() => loadConfig({ DATA_DIR: tmpDir(), ADMIN_ID: 'abc', URLS: 'example.com,ftp://x.example', CHECK_INTERVAL: '-1' }), (err) => {
        assert.strictEqual(err.configErrors.length, 5, err.message);
        assert.match(err.message, /BOT_TOKEN/);
        assert.match(err.message, /ADMIN_ID/);
        assert.match(err.message, /example\.com/);
        assert.match(err.message, /ftp:\/\/x\.example/);
        assert.match(err.message, /CHECK_INTERVAL/);
        return true;
    });
});

test('sin URLS ni monitors.json es un error', () => {
    assert.throws(() => loadConfig({ ...base(), URLS: ' , ' }), /URLS está vacía/);
    assert.throws(() => loadConfig({ ...base(), URLS: undefined }), /URLS está vacía/);
});

test('rechaza intervalos demasiado pequeños y números con basura', () => {
    assert.throws(() => loadConfig({ ...base(), CHECK_INTERVAL: '1000' }), /CHECK_INTERVAL/);
    assert.throws(() => loadConfig({ ...base(), CHECK_INTERVAL: '60s' }), /CHECK_INTERVAL/);
    assert.throws(() => loadConfig({ ...base(), ADMIN_ID: '12abc' }), /ADMIN_ID/);
    assert.throws(() => loadConfig({ ...base(), FAIL_THRESHOLD: '0' }), /FAIL_THRESHOLD/);
});

test('HEARTBEAT_URL opcional y validada', () => {
    assert.strictEqual(loadConfig({ ...base(), HEARTBEAT_URL: 'https://hc.example/ping/x' }).heartbeatUrl, 'https://hc.example/ping/x');
    assert.throws(() => loadConfig({ ...base(), HEARTBEAT_URL: 'nope' }), /HEARTBEAT_URL/);
});

test('varios administradores y chats solo de alertas', () => {
    const c = loadConfig({ ...base(), ADMIN_ID: undefined, ADMIN_IDS: '1, 2,2', ALERT_CHAT_IDS: '-1001234,2' });
    assert.deepStrictEqual(c.adminIds, [1, 2]);
    assert.deepStrictEqual(c.alertChatIds, [-1001234]);
    assert.deepStrictEqual(c.recipients, [1, 2, -1001234]);
    assert.throws(() => loadConfig({ ...base(), ADMIN_IDS: '1,-5' }), /ADMIN_IDS: "-5"/);
    assert.throws(() => loadConfig({ ...base(), ALERT_CHAT_IDS: 'grupo' }), /ALERT_CHAT_IDS/);
    assert.throws(() => loadConfig({ ...base(), ADMIN_ID: '' }), /ADMIN_IDS falta/);
});

test('TLS_WARN_DAYS: lista ordenada, 0 desactiva, valores inválidos fallan', () => {
    assert.deepStrictEqual(loadConfig({ ...base(), TLS_WARN_DAYS: '3,30,7' }).tlsWarnDays, [30, 7, 3]);
    assert.deepStrictEqual(loadConfig({ ...base(), TLS_WARN_DAYS: '0' }).tlsWarnDays, []);
    assert.throws(() => loadConfig({ ...base(), TLS_WARN_DAYS: 'pronto' }), /TLS_WARN_DAYS/);
});

test('monitors.json tiene prioridad sobre URLS y admite opciones por URL', () => {
    const env = base();
    fs.writeFileSync(path.join(env.DATA_DIR, 'monitors.json'), JSON.stringify({
        monitors: ['https://x.example', { url: 'https://y.example', name: 'Y', expectStatus: 204, keyword: 'ok', timeout: 3000 }],
    }));
    const c = loadConfig(env);
    assert.deepStrictEqual(urls(c), ['https://x.example', 'https://y.example']);
    assert.deepStrictEqual(c.targets[1], { url: 'https://y.example', name: 'Y', expectStatus: [204], keyword: 'ok', timeout: 3000, method: 'GET' });
    assert.strictEqual(c.targetsSource, path.join(env.DATA_DIR, 'monitors.json'));
    assert.match(c.warnings[0], /URLS se ignora/);
});

test('monitors.json inválido impide arrancar con un error claro', () => {
    const env = base();
    const file = path.join(env.DATA_DIR, 'monitors.json');
    fs.writeFileSync(file, '{"monitors": [');
    assert.throws(() => loadConfig(env), /no es JSON válido/);
    fs.writeFileSync(file, JSON.stringify({ monitors: [{ url: 'https://x.example', keywrd: 'typo' }, 'https://x.example', 'https://x.example'] }));
    assert.throws(() => loadConfig(env), (err) => {
        assert.match(err.message, /desconocido\(s\) "keywrd"/);
        assert.match(err.message, /repetida/);
        return true;
    });
});

test('NOTIFY_PORT y NOTIFY_TOKEN: receptor desactivado por defecto', () => {
    for (const env of [base(), { ...base(), NOTIFY_PORT: ' ', NOTIFY_TOKEN: '' }]) {
        const c = loadConfig(env);
        assert.strictEqual(c.notifyPort, null);
        assert.strictEqual(c.notifyToken, null);
        assert.deepStrictEqual(c.warnings, []);
    }
});

test('NOTIFY_PORT y NOTIFY_TOKEN válidos (con espacios alrededor)', () => {
    const token = 'x'.repeat(32);
    const c = loadConfig({ ...base(), NOTIFY_PORT: ' 8787 ', NOTIFY_TOKEN: `  ${token} ` });
    assert.strictEqual(c.notifyPort, 8787);
    assert.strictEqual(c.notifyToken, token);
    for (const port of ['1024', '65535']) {
        assert.strictEqual(loadConfig({ ...base(), NOTIFY_PORT: port, NOTIFY_TOKEN: token }).notifyPort, Number(port));
    }
});

test('NOTIFY_PORT fuera de rango o que no es un entero', () => {
    for (const port of ['0', '80', '1023', '65536', '-8787', '8787.5', '8787x', '0x2253', '1e4']) {
        assert.throws(() => loadConfig({ ...base(), NOTIFY_PORT: port, NOTIFY_TOKEN: 'x'.repeat(32) }), /NOTIFY_PORT debe ser/, port);
    }
});

test('NOTIFY_TOKEN ausente, corto o no apto para una cabecera, sin mostrarlo', () => {
    const load = (token) => () => loadConfig({ ...base(), NOTIFY_PORT: '8787', NOTIFY_TOKEN: token });
    assert.throws(load(undefined), /NOTIFY_TOKEN falta/);
    assert.throws(load('   '), /NOTIFY_TOKEN falta/);
    for (const token of [` ${'s'.repeat(31)} `, `${'s'.repeat(20)} ${'s'.repeat(20)}`, 'ñ'.repeat(40)]) {
        assert.throws(load(token), (err) => {
            assert.match(err.message, /NOTIFY_TOKEN/);
            assert.ok(!err.message.includes(token.trim()));
            return true;
        });
    }
});

test('NOTIFY_TOKEN sin NOTIFY_PORT se ignora con un aviso que no lo muestra', () => {
    const token = 's'.repeat(40);
    const c = loadConfig({ ...base(), NOTIFY_TOKEN: token });
    assert.strictEqual(c.notifyPort, null);
    assert.strictEqual(c.notifyToken, null);
    assert.strictEqual(c.warnings.length, 1);
    assert.match(c.warnings[0], /NOTIFY_TOKEN se ignora/);
    assert.ok(!c.warnings[0].includes(token));
});
