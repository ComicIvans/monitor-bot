const fs = require('fs');
const { writeFileAtomic } = require('./fsutil');
const { displayUrl } = require('./format');

const ALLOWED_KEYS = new Set(['url', 'name', 'expectStatus', 'keyword', 'timeout', 'method']);
const METHODS = new Set(['GET', 'HEAD']);
const MAX_KEYWORD = 200;

/** Para mensajes de error: nunca mostrar usuario/contraseña de la URL. */
const safeUrl = (url) => {
    const shown = /^[a-z][\w+.-]*:\/\//i.test(url) ? displayUrl(url) : url;
    // Si no se pudo parsear, ocultamos a mano cualquier "usuario:clave@".
    return shown.replace(/^([a-z][\w+.-]*:\/\/)?[^/@\s]*@/i, (_, scheme = '') => `${scheme}***@`);
};

const userError = (message) => Object.assign(new Error(message), { userError: true });

/**
 * Valida y normaliza un objetivo. Acepta una cadena (solo la URL) o un objeto:
 * { url, name?, expectStatus?: number[], keyword?, timeout?: ms, method?: 'GET'|'HEAD' }
 * Devuelve { target } o { error }.
 */
function parseTarget(input) {
    const raw = typeof input === 'string' ? { url: input } : input;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'cada monitor debe ser una URL o un objeto { "url": ... }' };

    const unknown = Object.keys(raw).filter((k) => !ALLOWED_KEYS.has(k));
    if (unknown.length) return { error: `campo(s) desconocido(s) ${unknown.map((k) => `"${k}"`).join(', ')} (válidos: ${[...ALLOWED_KEYS].join(', ')})` };

    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return { error: `URL no válida: "${safeUrl(url)}" (¿falta https://?)` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { error: `URL no válida: "${safeUrl(url)}" (solo se admite http:// o https://)` };
    }

    const target = { url, name: null, expectStatus: null, keyword: null, timeout: null, method: 'GET' };
    const label = `"${safeUrl(url)}"`;

    if (raw.name != null) {
        if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 64) return { error: `${label}: "name" debe ser un texto de 1 a 64 caracteres` };
        target.name = raw.name.trim();
    }
    if (raw.expectStatus != null) {
        const list = Array.isArray(raw.expectStatus) ? raw.expectStatus : [raw.expectStatus];
        if (!list.length || !list.every((c) => Number.isInteger(c) && c >= 100 && c <= 599)) {
            return { error: `${label}: "expectStatus" debe ser un código HTTP o una lista de ellos (100-599)` };
        }
        target.expectStatus = [...new Set(list)];
    }
    if (raw.keyword != null) {
        if (typeof raw.keyword !== 'string' || !raw.keyword || raw.keyword.length > MAX_KEYWORD) {
            return { error: `${label}: "keyword" debe ser un texto de 1 a ${MAX_KEYWORD} caracteres` };
        }
        target.keyword = raw.keyword;
    }
    if (raw.timeout != null) {
        if (!Number.isInteger(raw.timeout) || raw.timeout < 1000 || raw.timeout > 120000) {
            return { error: `${label}: "timeout" debe ser un entero entre 1000 y 120000 (ms)` };
        }
        target.timeout = raw.timeout;
    }
    if (raw.method != null) {
        const method = String(raw.method).toUpperCase();
        if (!METHODS.has(method)) return { error: `${label}: "method" debe ser GET o HEAD` };
        target.method = method;
    }
    if (target.keyword && target.method === 'HEAD') return { error: `${label}: "keyword" no se puede usar con method HEAD` };

    return { target, key: parsed.href };
}

/** Valida una lista de objetivos. Los duplicados son un error (salvo `ignoreDuplicates`). */
function parseTargets(list, { ignoreDuplicates = false } = {}) {
    const targets = [];
    const errors = [];
    const seen = new Set();
    list.forEach((item, i) => {
        const { target, key, error } = parseTarget(item);
        if (error) {
            errors.push(`monitor #${i + 1}: ${error}`);
            return;
        }
        if (seen.has(key)) {
            if (!ignoreDuplicates) errors.push(`monitor #${i + 1}: "${safeUrl(target.url)}" está repetida`);
            return;
        }
        seen.add(key);
        targets.push(target);
    });
    return { targets, errors };
}

/** Lee monitors.json. Devuelve null si no existe; lanza con todos los errores si es inválido. */
function loadTargetsFile(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw new Error(`No se puede leer ${file}: ${err.message}`, { cause: err });
    }
    let data;
    try {
        data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); // tolera el BOM de algunos editores de Windows
    } catch (err) {
        throw new Error(`${file} no es JSON válido: ${err.message}`, { cause: err });
    }
    const list = Array.isArray(data) ? data : data?.monitors;
    if (!Array.isArray(list)) throw new Error(`${file} debe contener { "monitors": [ ... ] }`);
    const { targets, errors } = parseTargets(list);
    if (errors.length) throw new Error(`${file} tiene errores:\n - ${errors.join('\n - ')}`);
    if (!targets.length) throw new Error(`${file} no contiene ningún monitor`);
    return targets;
}

/** Forma compacta para guardar: solo la URL si no hay opciones. */
const serializeTarget = (t) => {
    const out = { url: t.url };
    if (t.name) out.name = t.name;
    if (t.expectStatus) out.expectStatus = t.expectStatus;
    if (t.keyword) out.keyword = t.keyword;
    if (t.timeout) out.timeout = t.timeout;
    if (t.method !== 'GET') out.method = t.method;
    return Object.keys(out).length === 1 ? t.url : out;
};

/** Guarda monitors.json de forma atómica. */
function saveTargetsFile(file, targets) {
    writeFileAtomic(file, `${JSON.stringify({ monitors: targets.map(serializeTarget) }, null, 2)}\n`);
}

const sameUrl = (a, b) => {
    try {
        return new URL(a).href === new URL(b).href;
    } catch {
        return a === b;
    }
};

/**
 * Altas y bajas de monitores desde Telegram. Guarda monitors.json (creándolo a partir de URLS
 * la primera vez) y actualiza el monitor. Las operaciones se ejecutan de una en una.
 */
function createTargetsController({ file, monitor, source, log }) {
    let currentSource = source;
    let chain = Promise.resolve();
    const exclusive = (fn) => {
        const p = chain.then(fn);
        chain = p.catch(() => {});
        return p;
    };

    const serializeAll = (list) => JSON.stringify(list.map(serializeTarget));

    /**
     * Antes de escribir, comprueba que monitors.json no se ha editado a mano desde que se cargó:
     * si no, /add y /remove borrarían esos cambios sin avisar.
     */
    const ensureInSync = () => {
        let onDisk;
        try {
            onDisk = loadTargetsFile(file);
        } catch (err) {
            const detail = err.message.split('\n').slice(-1)[0].trim();
            throw userError(`monitors.json tiene cambios no válidos en disco (${detail}). Corrígelo y reinicia el bot.`);
        }
        if (onDisk === null) return; // no existe (o se borró): se creará con la lista actual
        if (currentSource !== file) {
            throw userError('monitors.json se ha creado mientras el bot funcionaba: reinicia el bot para cargarlo antes de usar /add o /remove.');
        }
        if (serializeAll(onDisk) !== serializeAll(monitor.getTargets())) {
            throw userError('monitors.json ha cambiado en disco desde el arranque: reinicia el bot para aplicar esos cambios antes de usar /add o /remove (si no, se perderían).');
        }
    };

    const commit = async (next) => {
        saveTargetsFile(file, next); // si falla, no se toca nada
        const createdFile = currentSource !== file;
        currentSource = file;
        const { droppedAlerts = 0 } = (await monitor.setTargets(next)) || {};
        if (createdFile) log.info(`Creado ${file}: a partir de ahora los monitores se leen de ahí y URLS se ignora.`);
        return { createdFile, droppedAlerts };
    };

    const add = (input) => exclusive(async () => {
        const { target, error } = parseTarget(input);
        if (error) throw userError(error);
        const current = monitor.getTargets();
        if (current.some((t) => sameUrl(t.url, target.url))) throw userError('esa URL ya se está monitorizando');
        ensureInSync();
        const result = await commit([...current, target]);
        return { target, ...result };
    });

    /** `ref` es el número de /list (empezando en 1) o la URL. */
    const remove = (ref) => exclusive(async () => {
        ensureInSync();
        const current = monitor.getTargets();
        const index = /^\d+$/.test(ref) ? Number(ref) - 1 : current.findIndex((t) => sameUrl(t.url, ref));
        if (index < 0 || index >= current.length) throw userError('no encuentro ese monitor (usa el número de /list o la URL exacta)');
        if (current.length === 1) throw userError('no se puede eliminar el último monitor');
        const target = current[index];
        const result = await commit(current.filter((_, i) => i !== index));
        return { target, ...result };
    });

    return { add, remove, source: () => currentSource };
}

module.exports = { parseTarget, parseTargets, loadTargetsFile, saveTargetsFile, serializeTarget, sameUrl, createTargetsController };
