const tls = require('tls');
const net = require('net');

/**
 * Consulta el certificado TLS de una URL https y devuelve { validTo: ISO, subject, issuer }.
 * No valida la cadena (para poder informar aunque esté caducado); lanza si no conecta.
 */
function getCertificate(url, { timeout = 10000 } = {}) {
    const { hostname, port } = new URL(url);
    const host = hostname.replace(/^\[|\]$/g, '');
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host,
            port: Number(port) || 443,
            servername: net.isIP(host) ? undefined : host,
            rejectUnauthorized: false,
        });
        const done = (fn, value) => {
            clearTimeout(timer);
            socket.destroy();
            fn(value);
        };
        const timer = setTimeout(() => done(reject, Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeout);
        socket.once('secureConnect', () => {
            const cert = socket.getPeerCertificate();
            if (!cert || !cert.valid_to) return done(reject, new Error('el servidor no presentó certificado'));
            return done(resolve, {
                validTo: new Date(cert.valid_to).toISOString(),
                subject: cert.subject?.CN || null,
                issuer: cert.issuer?.O || cert.issuer?.CN || null,
            });
        });
        socket.once('error', (err) => done(reject, err));
    });
}

module.exports = { getCertificate };
