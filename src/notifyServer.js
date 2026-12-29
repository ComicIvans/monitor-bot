const http = require('http');
const crypto = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { escapeHtml } = require('./format');

/** Fijo a propósito: el receptor solo es para servicios de la misma máquina. */
const HOST = '127.0.0.1';
const NOTIFY_PATH = '/notify';
const MAX_BODY = 4096;
const MAX_TEXT = 500;
/** Margen para que quien envía un cuerpo demasiado grande pueda leer el 413 antes del corte. */
const LINGER_MS = 250;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Oculta tokens de Telegram si una librería de red incluye la URL completa en el mensaje de error. */
const sanitizeError = (err) => String(err?.message || 'error desconocido')
    .replace(/\/bot[^/\s'"]+/gi, '/bot<oculto>');

const reply = (res, status, payload, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
};

/**
 * Responde 413 y corta la conexión. El resto del cuerpo se descarta sin guardarlo: si se cerrara
 * con datos sin leer, el cliente recibiría un reset y podría perder la respuesta.
 */
const rejectTooLarge = (req, res) => {
    const body = JSON.stringify({ error: 'payload too large' });
    res.writeHead(413, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
    });
    res.write(body);
    const timer = setTimeout(() => res.end(), LINGER_MS);
    const finish = () => {
        clearTimeout(timer);
        res.end();
    };
    req.once('end', finish);
    req.once('close', finish);
    req.resume();
};

/** Devuelve el texto del aviso, o null si el cuerpo no es UTF-8 ni JSON válido. */
const parseText = (body) => {
    let raw;
    try {
        raw = Buffer.isBuffer(body) ? utf8.decode(body) : String(body);
    } catch {
        return null;
    }
    let data;
    try {
        data = JSON.parse(raw);
    } catch {
        return null;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
    const { text } = data;
    if (typeof text !== 'string' || !text.trim() || Array.from(text).length > MAX_TEXT) return null;
    return text;
};

/**
 * Receptor HTTP local: `POST /notify` con `{"text": "..."}` reenvía el texto a los administradores.
 *
 * Responde 202 en cuanto el aviso entra en la cola (en memoria y acotada); la entrega es
 * secuencial y en segundo plano. Un aviso que no se puede entregar tras los reintentos se pierde
 * y queda en el log.
 */
function createNotifyServer({
    port, token, adminIds, send, log,
    maxQueue = 32, retryDelays = [500, 2000], requestTimeout = 5000, closeTimeout = 3000,
}) {
    const tokenHash = sha256(token);
    const closing = new AbortController();
    const queue = []; // incluye el aviso que se está enviando
    let draining = null;
    let expired = false;
    let closePromise = null;

    const isAuthorized = (header) => {
        const match = /^Bearer +(.+)$/i.exec(header || '');
        return match !== null && crypto.timingSafeEqual(sha256(match[1]), tokenHash);
    };

    const deliver = async (chatId, html) => {
        for (let attempt = 0; ; attempt += 1) {
            try {
                await send(chatId, html);
                return;
            } catch (err) {
                const reason = sanitizeError(err);
                if (err.permanent || attempt >= retryDelays.length || closing.signal.aborted) {
                    log.error(`Notificación local no entregada a ${chatId}: ${reason}`);
                    return;
                }
                log.warn(`Fallo al enviar una notificación local a ${chatId}, se reintentará: ${reason}`);
                // Si se cierra durante la espera, se hace un último intento inmediato.
                await sleep(retryDelays[attempt], undefined, { signal: closing.signal }).catch(() => {});
            }
        }
    };

    const drain = async () => {
        while (queue.length && !expired) {
            for (const chatId of adminIds) {
                if (expired) return;
                await deliver(chatId, queue[0]);
            }
            queue.shift();
        }
        draining = null;
    };

    const accept = (res, text) => {
        if (closing.signal.aborted) return reply(res, 503, { error: 'shutting down' }, { Connection: 'close' });
        if (queue.length >= maxQueue) return reply(res, 429, { error: 'queue full' });
        queue.push(escapeHtml(text));
        draining ??= drain();
        return reply(res, 202, { ok: true });
    };

    const handle = (req, res) => {
        if (req.url !== NOTIFY_PATH) return reply(res, 404, { error: 'not found' });
        if (req.method !== 'POST') return reply(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
        if (!isAuthorized(req.headers.authorization)) {
            return reply(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        }
        const mediaType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (mediaType !== 'application/json') return reply(res, 415, { error: 'unsupported media type' });
        if (Number(req.headers['content-length']) > MAX_BODY) return rejectTooLarge(req, res);

        const chunks = [];
        let size = 0;
        const onData = (chunk) => {
            size += chunk.length;
            if (size <= MAX_BODY) {
                chunks.push(chunk);
                return;
            }
            req.off('data', onData);
            req.off('end', onEnd);
            rejectTooLarge(req, res);
        };
        const onEnd = () => {
            const text = parseText(Buffer.concat(chunks));
            if (text === null) reply(res, 400, { error: 'invalid payload' });
            else accept(res, text);
        };
        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', () => {}); // el cliente cortó a medias: no hay a quién responder
        return undefined;
    };

    const server = http.createServer({
        headersTimeout: requestTimeout,
        requestTimeout,
        keepAliveTimeout: requestTimeout,
        // Node solo revisa esos límites cada cierto tiempo (30 s por defecto).
        connectionsCheckingInterval: Math.min(1000, requestTimeout),
    }, handle);
    server.setTimeout(requestTimeout);

    /** Empieza a escuchar. Devuelve la dirección real (útil con `port: 0`). */
    const start = () => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, () => {
            server.off('error', reject);
            server.on('error', (err) => log.error('Error en el receptor de notificaciones locales:', err.message));
            resolve(server.address());
        });
    });

    /** Deja de aceptar avisos y espera, como mucho `closeTimeout`, a entregar los ya aceptados. */
    const close = () => {
        closePromise ??= (async () => {
            closing.abort();
            const serverClosed = new Promise((resolve) => { server.close(() => resolve()); });
            let timer;
            await Promise.race([draining, new Promise((resolve) => { timer = setTimeout(resolve, closeTimeout); })]);
            clearTimeout(timer);
            expired = true;
            if (queue.length) log.warn(`Receptor cerrado con ${queue.length} notificación(es) local(es) sin entregar.`);
            server.closeAllConnections();
            await serverClosed;
        })();
        return closePromise;
    };

    return { start, close, address: () => server.address() };
}

module.exports = { createNotifyServer, MAX_BODY, MAX_TEXT };
