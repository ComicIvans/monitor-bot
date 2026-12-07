const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    parseTarget, loadTargetsFile, saveTargetsFile, createTargetsController,
} = require('../src/targets');

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-bot-t-')), 'monitors.json');

test('parseTarget valida cada opción', () => {
    assert.deepStrictEqual(parseTarget('https://a.example').target, {
        url: 'https://a.example', name: null, expectStatus: null, keyword: null, timeout: null, method: 'GET',
    });
    assert.deepStrictEqual(parseTarget({ url: 'https://a.example', method: 'head', expectStatus: [200, 200, 301] }).target.expectStatus, [200, 301]);
    assert.match(parseTarget('a.example').error, /URL no válida/);
    assert.match(parseTarget({ url: 'https://a.example', expectStatus: [999] }).error, /expectStatus/);
    assert.match(parseTarget({ url: 'https://a.example', timeout: 10 }).error, /timeout/);
    assert.match(parseTarget({ url: 'https://a.example', method: 'POST' }).error, /method/);
    assert.match(parseTarget({ url: 'https://a.example', method: 'HEAD', keyword: 'x' }).error, /HEAD/);
    assert.match(parseTarget({ url: 'https://a.example', name: 'x'.repeat(65) }).error, /name/);
    assert.match(parseTarget(42).error, /URL o un objeto/);
});

test('guardar y cargar conserva las opciones y usa la forma compacta', () => {
    const file = tmpFile();
    const targets = [parseTarget('https://a.example').target, parseTarget({ url: 'https://b.example', name: 'B', keyword: 'ok' }).target];
    saveTargetsFile(file, targets);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(raw, { monitors: ['https://a.example', { url: 'https://b.example', name: 'B', keyword: 'ok' }] });
    assert.deepStrictEqual(loadTargetsFile(file), targets);
    assert.strictEqual(loadTargetsFile(`${file}.no-existe`), null);
});

function fakeMonitor(urls) {
    let targets = urls.map((url) => parseTarget(url).target);
    return {
        getTargets: () => [...targets],
        setTargets: async (next) => { targets = [...next]; },
    };
}

test('/add crea monitors.json a partir de URLS la primera vez', async () => {
    const file = tmpFile();
    const monitor = fakeMonitor(['https://a.example']);
    const ctl = createTargetsController({ file, monitor, source: 'URLS', log: silent });
    const r1 = await ctl.add({ url: 'https://b.example', name: 'B' });
    assert.strictEqual(r1.createdFile, true);
    assert.strictEqual(ctl.source(), file);
    assert.deepStrictEqual(loadTargetsFile(file).map((t) => t.url), ['https://a.example', 'https://b.example']);
    const r2 = await ctl.add({ url: 'https://c.example' });
    assert.strictEqual(r2.createdFile, false);
    assert.strictEqual(monitor.getTargets().length, 3);
});

test('/add rechaza duplicados y URLs inválidas sin tocar nada', async () => {
    const file = tmpFile();
    const monitor = fakeMonitor(['https://a.example']);
    const ctl = createTargetsController({ file, monitor, source: 'URLS', log: silent });
    await assert.rejects(ctl.add({ url: 'https://A.example/' }), /ya se está monitorizando/);
    await assert.rejects(ctl.add({ url: 'nope' }), /URL no válida/);
    assert.strictEqual(fs.existsSync(file), false);
});

test('/remove por número o por URL; no deja la lista vacía', async () => {
    const file = tmpFile();
    const monitor = fakeMonitor(['https://a.example', 'https://b.example', 'https://c.example']);
    const ctl = createTargetsController({ file, monitor, source: file, log: silent });
    assert.strictEqual((await ctl.remove('2')).target.url, 'https://b.example');
    assert.strictEqual((await ctl.remove('https://c.example/')).target.url, 'https://c.example');
    await assert.rejects(ctl.remove('1'), /último monitor/);
    await assert.rejects(ctl.remove('9'), /no encuentro/);
    assert.deepStrictEqual(loadTargetsFile(file).map((t) => t.url), ['https://a.example']);
});

test('si no se puede escribir monitors.json, el monitor no cambia', async () => {
    const file = path.join(tmpFile(), 'no-existe', 'monitors.json');
    const monitor = fakeMonitor(['https://a.example']);
    const ctl = createTargetsController({ file, monitor, source: 'URLS', log: silent });
    await assert.rejects(ctl.add({ url: 'https://b.example' }));
    assert.strictEqual(monitor.getTargets().length, 1);
    assert.strictEqual(ctl.source(), 'URLS');
});

test('no pisa cambios hechos a mano en monitors.json con el bot en marcha', async () => {
    const file = tmpFile();
    const monitor = fakeMonitor(['https://a.example']);
    saveTargetsFile(file, monitor.getTargets());
    const ctl = createTargetsController({ file, monitor, source: file, log: silent });
    fs.writeFileSync(file, JSON.stringify({ monitors: ['https://a.example', 'https://editado.example'] }));
    await assert.rejects(ctl.add({ url: 'https://b.example' }), /ha cambiado en disco/);
    fs.writeFileSync(file, '{ roto');
    await assert.rejects(ctl.remove('1'), /cambios no válidos/);
    assert.match(fs.readFileSync(file, 'utf8'), /roto/, 'el fichero no se toca');

    // Creado a mano mientras se usaba URLS.
    const ctl2 = createTargetsController({ file: tmpFile(), monitor, source: 'URLS', log: silent });
    const file2 = path.join(path.dirname(file), 'otro.json');
    saveTargetsFile(file2, monitor.getTargets());
    const ctl3 = createTargetsController({ file: file2, monitor, source: 'URLS', log: silent });
    await assert.rejects(ctl3.add({ url: 'https://b.example' }), /se ha creado mientras/);
    assert.strictEqual((await ctl2.add({ url: 'https://b.example' })).createdFile, true);
});

test('los errores no muestran credenciales de la URL', () => {
    for (const url of ['ftp://user:secreto@a.example/', 'https://user:secreto@a b.example/', 'user:secreto@a.example']) {
        const { error } = parseTarget(url);
        assert.ok(error, url);
        assert.doesNotMatch(error, /secreto/, url);
    }
});

test('acepta monitors.json con BOM (guardado con el Bloc de notas)', () => {
    const file = tmpFile();
    fs.writeFileSync(file, String.fromCharCode(0xfeff) + `${JSON.stringify({ monitors: ['https://a.example'] })}`);
    assert.deepStrictEqual(loadTargetsFile(file).map((t) => t.url), ['https://a.example']);
});

test('/remove devuelve las alertas pendientes descartadas', async () => {
    const monitor = { ...fakeMonitor(['https://a.example', 'https://b.example']) };
    const setTargets = monitor.setTargets;
    monitor.setTargets = async (next) => { await setTargets(next); return { droppedAlerts: 2 }; };
    const ctl = createTargetsController({ file: tmpFile(), monitor, source: 'URLS', log: silent });
    assert.strictEqual((await ctl.remove('1')).droppedAlerts, 2);
});

test('las operaciones simultáneas se aplican de una en una', async () => {
    const file = tmpFile();
    const monitor = fakeMonitor(['https://a.example']);
    const ctl = createTargetsController({ file, monitor, source: file, log: silent });
    await Promise.all([ctl.add({ url: 'https://b.example' }), ctl.add({ url: 'https://c.example' })]);
    assert.deepStrictEqual(loadTargetsFile(file).map((t) => t.url), ['https://a.example', 'https://b.example', 'https://c.example']);
});
