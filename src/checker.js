const axios = require('axios');
const http = require('http');
const https = require('https');

const USER_AGENT = 'MonitorBot/2.0 (+https://github.com/ComicIvans/monitor-bot)';
/** Máximo que se lee del cuerpo buscando la palabra clave. */
const MAX_KEYWORD_BYTES = 1024 * 1024;

const ERROR_LABELS = {
    ECONNREFUSED: 'Conexión rechazada',
    ECONNRESET: 'Conexión cortada',
    ENOTFOUND: 'Dominio no encontrado (DNS)',
    EAI_AGAIN: 'Fallo temporal de DNS',
    EHOSTUNREACH: 'Host inalcanzable',
    ENETUNREACH: 'Red inalcanzable',
    ETIMEDOUT: 'Tiempo de espera agotado',
    ECONNABORTED: 'Tiempo de espera agotado',
    ERR_CANCELED: 'Tiempo de espera agotado',
    ABORT_ERR: 'Tiempo de espera agotado',
    CERT_HAS_EXPIRED: 'Certificado TLS caducado',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Certificado TLS no válido para este dominio',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Certificado TLS autofirmado',
    SELF_SIGNED_CERT_IN_CHAIN: 'Certificado TLS autofirmado en la cadena',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'No se puede verificar el certificado TLS',
    ERR_FR_TOO_MANY_REDIRECTS: 'Demasiadas redirecciones',
};

const describeError = (err) => {
    const code = err.code || err.cause?.code;
    if (code && ERROR_LABELS[code]) return `${ERROR_LABELS[code]} (${code})`;
    return code ? `${err.message} (${code})` : err.message || String(err);
};

/** Decodificador para el charset de la respuesta (utf-8 si no lo indica o no se conoce). */
const decoderFor = (contentType) => {
    const label = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType || '')?.[1];
    try {
        return new TextDecoder(label || 'utf-8');
    } catch {
        return new TextDecoder('utf-8');
    }
};

/**
 * Lee el cuerpo (como mucho `limit` bytes) hasta encontrar `keyword`.
 * Resuelve 'found', 'missing' (terminó sin aparecer) o 'limit' (no apareció en los primeros `limit` bytes).
 */
const bodyContains = (stream, keyword, limit, contentType) => new Promise((resolve, reject) => {
    const decoder = decoderFor(contentType);
    let text = '';
    let bytes = 0;
    let settled = false;
    const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
    };
    const finish = (result) => {
        settle(resolve, result); // primero resolver: destroy() puede emitir 'error'/'aborted' en el acto
        stream.removeAllListeners('data');
        stream.on('error', () => {});
        stream.destroy();
    };
    stream.on('data', (chunk) => {
        bytes += chunk.length;
        text += decoder.decode(chunk, { stream: true });
        if (text.includes(keyword)) return finish('found');
        if (bytes >= limit) return finish('limit');
        // Solo hace falta conservar el final por si la palabra queda partida entre trozos.
        if (text.length > keyword.length * 2) text = text.slice(-keyword.length);
        return undefined;
    });
    stream.on('end', () => {
        text += decoder.decode();
        settle(resolve, text.includes(keyword) ? 'found' : 'missing');
    });
    stream.on('error', (err) => settle(reject, err));
    stream.on('aborted', () => settle(reject, Object.assign(new Error('respuesta interrumpida'), { code: 'ECONNRESET' })));
});

const statusOk = (status, expected) => (expected ? expected.includes(status) : status >= 200 && status < 300);

/** Si se espera una redirección (3xx), hay que mirar esa respuesta y no seguirla. */
const expectsRedirect = (expected) => Boolean(expected?.some((s) => s >= 300 && s < 400));

/**
 * Crea una función check(target) que NUNCA lanza y siempre termina antes del timeout
 * (más un pequeño margen). `target` puede ser una URL o { url, expectStatus, keyword, timeout, method }.
 * Devuelve { ok, status, error, ms }.
 */
function createChecker({ timeout: defaultTimeout = 10000 } = {}) {
    const client = axios.create({
        maxRedirects: 5,
        // Sin keep-alive: cada comprobación abre conexión nueva, como un visitante real.
        httpAgent: new http.Agent({ keepAlive: false }),
        httpsAgent: new https.Agent({ keepAlive: false }),
        // Solo se lee el cuerpo si hay que buscar una palabra clave.
        responseType: 'stream',
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
    });

    return async function check(input) {
        const target = typeof input === 'string' ? { url: input } : input;
        const timeout = target.timeout || defaultTimeout;
        const started = Date.now();
        const signal = AbortSignal.timeout(timeout); // límite total, incluida la lectura del cuerpo
        let res;
        try {
            res = await client.request({
                url: target.url,
                method: target.method || 'GET',
                maxRedirects: expectsRedirect(target.expectStatus) ? 0 : 5,
                timeout, // inactividad del socket
                signal,
                decompress: Boolean(target.keyword),
            });
            const ms = Date.now() - started;
            if (!statusOk(res.status, target.expectStatus)) {
                res.data?.destroy?.();
                const expected = target.expectStatus ? ` (se esperaba ${target.expectStatus.join('/')})` : '';
                return { ok: false, status: res.status, error: `HTTP ${res.status}${expected}`, ms };
            }
            if (target.keyword) {
                const found = await new Promise((resolve, reject) => {
                    signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { code: 'ABORT_ERR' })), { once: true });
                    bodyContains(res.data, target.keyword, MAX_KEYWORD_BYTES, res.headers?.['content-type']).then(resolve, reject);
                });
                if (found !== 'found') {
                    const where = found === 'limit' ? ` en el primer ${MAX_KEYWORD_BYTES / 1024 / 1024} MB` : '';
                    return { ok: false, status: res.status, error: `No aparece la palabra clave "${target.keyword}"${where}`, ms: Date.now() - started };
                }
            } else {
                res.data?.destroy?.();
            }
            return { ok: true, status: res.status, error: null, ms };
        } catch (err) {
            res?.data?.destroy?.();
            return { ok: false, status: null, error: describeError(err), ms: Date.now() - started };
        }
    };
}

module.exports = { createChecker, describeError, USER_AGENT };
