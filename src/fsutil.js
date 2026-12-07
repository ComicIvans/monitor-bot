const fs = require('fs');

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Pausa síncrona corta (para reintentar el rename sin volver asíncrono el guardado). */
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * En Windows, un antivirus o un cliente de sincronización puede tener el fichero abierto un
 * instante y hacer fallar el rename con EPERM/EBUSY: se reintenta unas cuantas veces.
 */
const renameWithRetry = (from, to, attempts = 5) => {
    for (let i = 1; ; i += 1) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err) {
            if (i >= attempts || !RETRYABLE.has(err.code)) throw err;
            pause(50 * i);
        }
    }
};

/** Escribe un fichero de forma atómica (temporal + rename). Lanza si no puede. */
const writeFileAtomic = (file, content) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, content);
    renameWithRetry(tmp, file);
};

module.exports = { writeFileAtomic, renameWithRetry };
