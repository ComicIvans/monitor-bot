const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { getCertificate } = require('../src/tlscheck');

// Certificado autofirmado solo para tests (CN=localhost, válido hasta 2126).
const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f));

test('lee la caducidad del certificado aunque no sea de confianza', async (t) => {
    const server = https.createServer({ key: fixture('localhost.key'), cert: fixture('localhost.crt') }, (req, res) => res.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const { port } = server.address();
    for (const host of ['localhost', '127.0.0.1']) {
        const cert = await getCertificate(`https://${host}:${port}/`);
        assert.match(cert.validTo, /^2126-/);
        assert.strictEqual(cert.subject, 'localhost');
    }
});

test('falla si no conecta o si no responde a tiempo', async (t) => {
    const closed = net.createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    const closedPort = closed.address().port;
    await new Promise((r) => closed.close(r));
    await assert.rejects(getCertificate(`https://127.0.0.1:${closedPort}/`), /ECONNREFUSED/);

    const sockets = [];
    const silent = net.createServer((s) => sockets.push(s)); // acepta y no habla TLS
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    t.after(() => { sockets.forEach((s) => s.destroy()); silent.close(); });
    const start = Date.now();
    await assert.rejects(getCertificate(`https://127.0.0.1:${silent.address().port}/`, { timeout: 500 }), /timeout/);
    assert.ok(Date.now() - start < 2000);
});
