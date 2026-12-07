const test = require('node:test');
const assert = require('node:assert');
const {
    displayUrl, formatDuration, statusReport, escapeHtml, alertMessage, targetList,
} = require('../src/format');

test('oculta credenciales de la URL', () => {
    assert.strictEqual(displayUrl('https://user:pass@a.example/x'), 'https://a.example/x');
    assert.strictEqual(displayUrl('https://a.example/x'), 'https://a.example/x');
});

test('escapa HTML', () => {
    assert.strictEqual(escapeHtml('<a & b>'), '&lt;a &amp; b&gt;');
});

test('formatea duraciones', () => {
    assert.strictEqual(formatDuration(5000), '5 s');
    assert.strictEqual(formatDuration(65000), '1 min 5 s');
    assert.strictEqual(formatDuration(2 * 3600000 + 60000), '2 h 1 min');
    assert.strictEqual(formatDuration(26 * 3600000), '1 d 2 h');
});

test('el informe se parte en mensajes que caben en Telegram', () => {
    const snapshot = Array.from({ length: 200 }, (_, i) => ({
        url: `https://servicio-${i}.example/health/check`,
        entry: { up: true, fails: 0, last: { ok: true, status: 200, ms: 12 } },
    }));
    const messages = statusReport(snapshot);
    assert.ok(messages.length > 1);
    for (const m of messages) assert.ok(m.length <= 4000, `mensaje de ${m.length}`);
    const all = messages.join('\n');
    assert.ok(all.includes('servicio-0.example') && all.includes('servicio-199.example'));
});

test('una URL larguísima no deja el primer mensaje solo con la cabecera', () => {
    const messages = statusReport([{ url: `https://a.example/${'x'.repeat(5000)}`, entry: { up: true, fails: 0, last: null } }]);
    assert.strictEqual(messages.length, 1);
    assert.match(messages[0], /a\.example\/x+…/);
    assert.ok(messages[0].length <= 4000);
});

test('el informe distingue los estados', () => {
    const [msg] = statusReport([
        { url: 'https://a.example', entry: { up: true, fails: 0, last: { ok: true, status: 200, ms: 5 } } },
        { url: 'https://b.example', entry: { up: true, fails: 1, last: { ok: false, error: 'HTTP 500' } } },
        { url: 'https://c.example', entry: { up: false, fails: 3, last: { ok: false, error: 'HTTP 503' } } },
        { url: 'https://d.example', entry: { up: null, fails: 0, last: null } },
    ]);
    assert.match(msg, /🟢 <code>https:\/\/a\.example<\/code>\n {4}HTTP 200 en 5 ms/);
    assert.match(msg, /🟡 <code>https:\/\/b\.example/);
    assert.match(msg, /🔴 <code>https:\/\/c\.example/);
    assert.match(msg, /❔ <code>https:\/\/d\.example/);
});

test('alertas de certificado: a punto de caducar, caducado y renovado', () => {
    const target = { url: 'https://a.example', name: 'Web' };
    const now = Date.parse('2026-01-01T00:00:00Z');
    const soon = alertMessage(target, { type: 'tls', at: '2026-01-01T00:00:00Z', validTo: '2026-01-10T00:00:00Z', daysLeft: 9, issuer: 'R3' }, now);
    assert.match(soon, /🔒 <b>Certificado TLS a punto de caducar<\/b>\n<b>Web<\/b> · <code>https:\/\/a\.example<\/code>\nCaduca el 2026-01-10 00:00 UTC \(en 9 día\(s\)\)\nEmisor: R3/);
    assert.match(alertMessage(target, { type: 'tls', validTo: '2026-01-01T07:30:00Z', daysLeft: 0, msLeft: 7.5 * 3600000 }, now),
        /Caduca el 2026-01-01 07:30 UTC \(en 7 h\)/);
    assert.match(alertMessage(target, { type: 'tls', validTo: '2026-01-01T00:20:00Z', daysLeft: 0, msLeft: 20 * 60000 }, now),
        /\(en menos de 1 h\)/);
    assert.match(alertMessage(target, { type: 'tls', validTo: '2025-12-30T00:00:00Z', daysLeft: -2 }, now), /caducado[\s\S]*Caducó el 2025-12-30/);
    assert.match(alertMessage(target, { type: 'tls', validTo: '2026-01-01T10:00:00Z', daysLeft: 0 }, now), /\(hoy\)/);
    assert.match(alertMessage(target, { type: 'tls-renewed', validTo: '2026-04-01T00:00:00Z', daysLeft: 90 }, now), /renovado[\s\S]*2026-04-01/);
});

test('/status muestra los días que le quedan al certificado', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const [msg] = statusReport([{ url: 'https://a.example', entry: { up: true, fails: 0, last: { ok: true, status: 200, ms: 5 }, tls: { validTo: '2026-03-02T00:00:00Z' } } }], { now });
    assert.match(msg, /HTTP 200 en 5 ms · 🔒 60 d/);
    const entry = { up: true, fails: 0, last: { ok: true, status: 200, ms: 5 }, tls: { validTo: '2026-01-01T05:00:00Z', lastError: 'connect <ECONNREFUSED>' } };
    const [soon] = statusReport([{ url: 'https://a.example', entry }], { now });
    assert.match(soon, /🔒 5 h · ⚠️ TLS: connect &lt;ECONNREFUSED&gt;/);
});

test('/list numera los monitores y muestra sus opciones', () => {
    const [msg] = targetList([
        { target: { url: 'https://a.example', method: 'GET' }, entry: { up: true, fails: 0 } },
        { target: { url: 'https://b.example', name: 'B', expectStatus: [200, 401], keyword: '<ok>', timeout: 5000, method: 'HEAD' }, entry: null },
    ], { source: '/datos/monitors.json' });
    assert.match(msg, /1\. 🟢 <code>https:\/\/a\.example<\/code>\n2\. ❔ <b>B<\/b>/);
    assert.match(msg, /HEAD · espera 200\/401 · contiene "&lt;ok&gt;" · timeout 5 s/);
    assert.match(msg, /Origen: \/datos\/monitors\.json/);
});
