const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/state');

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-bot-'));

test('fichero inexistente devuelve estado vacío', () => {
    const store = createStore(path.join(tmpDir(), 'db.json'), silent);
    assert.deepStrictEqual(store.load(), {});
});

test('guarda y vuelve a cargar sin dejar el temporal', () => {
    const dir = tmpDir();
    const store = createStore(path.join(dir, 'db.json'), silent);
    store.save({ 'https://a.example': { up: true } });
    assert.deepStrictEqual(store.load(), { 'https://a.example': { up: true } });
    assert.deepStrictEqual(fs.readdirSync(dir), ['db.json']);
});

test('fichero corrupto se aparta y se avisa en el log', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'db.json');
    fs.writeFileSync(file, '{"https://a.ex');
    const errors = [];
    const store = createStore(file, { ...silent, error: (m) => errors.push(m) });
    assert.deepStrictEqual(store.load(), {});
    assert.strictEqual(errors.length, 1);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('db.json.corrupt-')));
});

test('save lanza si no se puede escribir', () => {
    const store = createStore(path.join(tmpDir(), 'no-existe', 'db.json'), silent);
    assert.throws(() => store.save({}));
});
