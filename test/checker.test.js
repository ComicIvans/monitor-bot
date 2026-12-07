const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { createChecker } = require('../src/checker');

const listen = (server) => new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});

test('checker', async (t) => {
    const intervals = [];
    const server = http.createServer((req, res) => {
        if (req.url === '/ok') return res.end('ok');
        if (req.url === '/503') { res.statusCode = 503; return res.end('down'); }
        if (req.url === '/loop') { res.writeHead(302, { Location: '/loop' }); return res.end(); }
        if (req.url === '/huge') {
            // Cuerpo "infinito": no debe descargarse.
            res.writeHead(200);
            const chunk = Buffer.alloc(64 * 1024, 'x');
            const iv = setInterval(() => res.write(chunk), 1);
            intervals.push(iv);
            res.on('close', () => clearInterval(iv));
            return undefined;
        }
        if (req.url === '/stream') {
            // Cabeceras completas y luego un cuerpo que gotea sin terminar nunca (SSE, MJPEG...).
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const iv = setInterval(() => res.write('data: x\n\n'), 100);
            intervals.push(iv);
            res.on('close', () => clearInterval(iv));
            return undefined;
        }
        if (req.url === '/hang') return undefined; // nunca responde
        if (req.url === '/json') return res.end('{"status":"ok","pad":"' + 'x'.repeat(5000) + '"}');
        if (req.url === '/gzip') {
            res.writeHead(200, { 'Content-Encoding': 'gzip' });
            return res.end(zlib.gzipSync('hola MARCA adiós'));
        }
        if (req.url === '/split') {
            // La palabra clave llega partida entre dos trozos.
            res.writeHead(200);
            res.write('aaaa PAL');
            return setTimeout(() => res.end('ABRA bbbb'), 50);
        }
        if (req.url === '/slowbody') {
            // Cabeceras rápidas y cuerpo infinito sin la palabra clave.
            res.writeHead(200);
            const iv = setInterval(() => res.write('.'), 50);
            intervals.push(iv);
            res.on('close', () => clearInterval(iv));
            return undefined;
        }
        if (req.url === '/method') return res.end(req.method);
        if (req.url === '/redirect') { res.writeHead(301, { Location: '/ok' }); return res.end(); }
        if (req.url === '/latin1') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=ISO-8859-1' });
            return res.end(Buffer.from('Información del año', 'latin1'));
        }
        if (req.url === '/big') {
            // 1,5 MB sin la palabra clave y luego termina.
            res.writeHead(200);
            return res.end(Buffer.alloc(1536 * 1024, 'y'));
        }
        res.statusCode = 404;
        return res.end();
    });
    const base = await listen(server);

    // Servidor que envía las cabeceras byte a byte sin terminar nunca:
    // el timeout de inactividad de axios no salta, solo el límite total.
    const sockets = new Set();
    const trickle = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => {});
        let iv = null;
        socket.once('data', () => {
            socket.write('HTTP/1.1 200 OK\r\nX-Slow: ');
            iv = setInterval(() => socket.write('X'), 100);
            intervals.push(iv);
        });
        socket.on('close', () => { clearInterval(iv); sockets.delete(socket); });
    });
    const trickleBase = await listen(trickle);

    const check = createChecker({ timeout: 1000 });

    t.after(() => {
        intervals.forEach(clearInterval);
        sockets.forEach((s) => s.destroy());
        server.closeAllConnections();
        server.close();
        trickle.close();
    });

    await t.test('2xx es OK e informa del tiempo', async () => {
        const r = await check(`${base}/ok`);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.error, null);
        assert.ok(r.ms >= 0);
    });

    await t.test('5xx es caída con el código como motivo', async () => {
        const r = await check(`${base}/503`);
        assert.deepStrictEqual([r.ok, r.status, r.error], [false, 503, 'HTTP 503']);
    });

    await t.test('conexión rechazada no lanza', async () => {
        const closed = net.createServer();
        const url = await listen(closed);
        await new Promise((r) => closed.close(r));
        const r = await check(url);
        assert.strictEqual(r.ok, false);
        assert.match(r.error, /ECONNREFUSED/);
    });

    await t.test('bucle de redirecciones es caída', async () => {
        const r = await check(`${base}/loop`);
        assert.strictEqual(r.ok, false);
        assert.match(r.error, /redirecciones|redirect/i);
    });

    await t.test('servidor que no responde corta en el timeout', async () => {
        const start = Date.now();
        const r = await check(`${base}/hang`);
        assert.strictEqual(r.ok, false);
        assert.ok(Date.now() - start < 2500, `tardó ${Date.now() - start} ms`);
    });

    await t.test('servidor que gotea datos sin parar corta en el límite total', async () => {
        const start = Date.now();
        const r = await check(trickleBase);
        assert.strictEqual(r.ok, false);
        assert.ok(Date.now() - start < 2500, `tardó ${Date.now() - start} ms`);
    });

    await t.test('un cuerpo que no termina nunca no bloquea la comprobación', async () => {
        const start = Date.now();
        const r = await check(`${base}/stream`);
        assert.strictEqual(r.ok, true);
        assert.ok(Date.now() - start < 2500, `tardó ${Date.now() - start} ms`);
    });

    await t.test('no descarga cuerpos enormes', async () => {
        const before = process.memoryUsage().rss;
        const start = Date.now();
        const r = await check(`${base}/huge`);
        assert.strictEqual(r.ok, true);
        assert.ok(Date.now() - start < 1000, `tardó ${Date.now() - start} ms`);
        await new Promise((res) => setTimeout(res, 300));
        assert.ok(process.memoryUsage().rss - before < 50 * 1024 * 1024, 'la memoria no debe dispararse');
    });

    await t.test('expectStatus acepta códigos distintos de 2xx y rechaza los demás', async () => {
        assert.strictEqual((await check({ url: `${base}/503`, expectStatus: [503] })).ok, true);
        const r = await check({ url: `${base}/ok`, expectStatus: [204] });
        assert.deepStrictEqual([r.ok, r.error], [false, 'HTTP 200 (se esperaba 204)']);
    });

    await t.test('si se espera un 3xx, no se sigue la redirección', async () => {
        const r = await check({ url: `${base}/redirect`, expectStatus: [301] });
        assert.deepStrictEqual([r.ok, r.status], [true, 301]);
        assert.deepStrictEqual((await check(`${base}/redirect`)).status, 200, 'sin 3xx esperado sí se sigue');
    });

    await t.test('palabra clave: respeta el charset y avisa si no está en el primer 1 MB', async () => {
        assert.strictEqual((await check({ url: `${base}/latin1`, keyword: 'Información del año' })).ok, true);
        const big = await check({ url: `${base}/big`, keyword: 'zzz' });
        assert.deepStrictEqual([big.ok, big.error], [false, 'No aparece la palabra clave "zzz" en el primer 1 MB']);
    });

    await t.test('palabra clave: encontrada, ausente, partida entre trozos y con gzip', async () => {
        assert.strictEqual((await check({ url: `${base}/json`, keyword: '"status":"ok"' })).ok, true);
        const missing = await check({ url: `${base}/json`, keyword: 'error' });
        assert.deepStrictEqual([missing.ok, missing.error], [false, 'No aparece la palabra clave "error"']);
        assert.strictEqual((await check({ url: `${base}/split`, keyword: 'PALABRA' })).ok, true);
        assert.strictEqual((await check({ url: `${base}/gzip`, keyword: 'MARCA' })).ok, true);
    });

    await t.test('palabra clave en un cuerpo infinito: corta en el timeout del monitor', async () => {
        const start = Date.now();
        const r = await check({ url: `${base}/slowbody`, keyword: 'nunca', timeout: 1000 });
        assert.strictEqual(r.ok, false);
        assert.ok(Date.now() - start < 2500, `tardó ${Date.now() - start} ms`);
    });

    await t.test('método HEAD y timeout por monitor', async () => {
        assert.strictEqual((await check({ url: `${base}/method`, method: 'HEAD' })).ok, true);
        const start = Date.now();
        await check({ url: `${base}/hang`, timeout: 300 });
        assert.ok(Date.now() - start < 900, `tardó ${Date.now() - start} ms`);
    });
});
