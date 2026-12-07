const { alertMessage, displayUrl } = require('./format');

const MAX_PENDING = 5;
const DAY = 24 * 3600 * 1000;
const TLS_RETRY_MS = 3600 * 1000;

const emptyEntry = () => ({ up: null, since: null, fails: 0, failingSince: null, last: null, pending: [], tls: null });
const isTlsEvent = (event) => event.type === 'tls' || event.type === 'tls-renewed';

/**
 * Normaliza una entrada leída de disco.
 * El formato antiguo ({ url: true|false }) no dice si se llegó a avisar: un `false` antiguo
 * se trata como desconocido para que, si sigue caída, se avise (como mucho, un aviso repetido).
 */
const migrateEntry = (value) => {
    if (value === true) return { ...emptyEntry(), up: true };
    if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyEntry();
    const entry = { ...emptyEntry(), ...value };
    if (!Array.isArray(entry.pending)) entry.pending = entry.pending ? [entry.pending] : [];
    entry.pending = entry.pending.map((e) => ({ ...e, sentTo: Array.isArray(e.sentTo) ? e.sentTo : [] }));
    return entry;
};

const isHttps = (url) => {
    try {
        return new URL(url).protocol === 'https:';
    } catch {
        return false;
    }
};

/**
 * Lógica de monitorización. Los ciclos se serializan y el estado vive en memoria
 * (el disco es solo respaldo).
 *
 * - Una URL pasa a OFFLINE tras `failThreshold` fallos consecutivos; a ONLINE con un éxito.
 * - Cada cambio se encola y se entrega a cada destinatario; se reintenta hasta que llega
 *   (los errores permanentes de un chat, p. ej. bot expulsado, no bloquean a los demás,
 *   pero si no llega a ningún chat se sigue reintentando).
 * - Una vez al día se mira la caducidad del certificado TLS de las URLs https.
 */
function createMonitor({
    targets: initialTargets,
    recipients,
    check,
    notify,
    store,
    getCertificate = null,
    failThreshold = 2,
    tlsWarnDays = [],
    tlsInterval = DAY,
    log,
    now = () => Date.now(),
}) {
    let targets = [...initialTargets];
    let state = {};
    let current = null; // promesa del ciclo en curso
    let saveFailing = false;
    let saveWarning = null; // { sentTo, done } del episodio actual de fallo al guardar

    const urls = () => targets.map((t) => t.url);

    const persist = () => {
        try {
            store.save(state);
            if (saveFailing) log.info('El estado vuelve a guardarse correctamente.');
            saveFailing = false;
            saveWarning = null;
        } catch (err) {
            log.error(`No se puede guardar el estado en ${store.file}: ${err.message}`);
            saveFailing = true;
        }
    };

    /**
     * Envía un texto a los destinatarios que aún no lo tienen (`sentTo` se va completando).
     * Devuelve true si ya no queda nada que reintentar:
     * - un fallo transitorio (Telegram caído, timeout...) corta y devuelve false;
     * - un fallo permanente de un chat (bot expulsado, chat inexistente) se omite para ese
     *   mensaje, salvo que no haya llegado a NINGÚN chat: entonces se devuelve false para
     *   reintentarlo más tarde en vez de perder la alerta.
     */
    const broadcast = async (text, sentTo = []) => {
        let chatProblems = 0;
        let otherProblems = 0;
        for (const chatId of recipients) {
            if (sentTo.includes(chatId)) continue;
            try {
                await notify(chatId, text);
                sentTo.push(chatId);
            } catch (err) {
                if (!err.permanent) {
                    log.error(`No se pudo enviar al chat ${chatId}: ${err.message}`);
                    return false;
                }
                log.error(`No se puede enviar al chat ${chatId}: ${err.message}. Se omite este chat para este mensaje.`);
                if (err.chatProblem) chatProblems += 1;
                else otherProblems += 1;
            }
        }
        if (!sentTo.length && chatProblems && !otherProblems) {
            log.error('El mensaje no ha llegado a ningún chat; se reintentará más tarde.');
            return false;
        }
        return true;
    };

    /** Avisa (una vez por episodio, reintentando hasta que llegue a todos) de que no se puede guardar. */
    const warnSaveFailure = async () => {
        if (!saveFailing) return;
        if (!saveWarning) saveWarning = { sentTo: [], done: false };
        if (saveWarning.done) return;
        saveWarning.done = await broadcast('⚠️ No puedo guardar el estado en disco. Sigo monitorizando con el estado en memoria, '
            + 'pero se perderá si me reinicio. Revisa el log.', saveWarning.sentTo);
    };

    const loadEntries = (loaded) => {
        const next = {};
        for (const url of urls()) {
            if (state[url]) {
                next[url] = state[url];
                continue;
            }
            const entry = migrateEntry(loaded?.[url]);
            // Los fallos sin confirmar de antes del reinicio no cuentan como "seguidos".
            if (entry.up !== false) {
                entry.fails = 0;
                entry.failingSince = null;
            }
            next[url] = entry;
        }
        return next;
    };

    const init = async () => {
        const loaded = store.load();
        state = loadEntries(loaded);
        const removed = Object.keys(loaded).filter((u) => !state[u]);
        if (removed.length) log.info(`Eliminadas del estado ${removed.length} URL(s) que ya no se monitorizan.`);
        persist();
        await warnSaveFailure();
    };

    /**
     * Encola un evento. Los avisos de TLS se fusionan (solo cuenta el último) y, si la cola
     * se llena, se descartan antes que los de caída/recuperación.
     */
    const enqueue = (entry, event) => {
        if (isTlsEvent(event)) entry.pending = entry.pending.filter((e) => !isTlsEvent(e));
        entry.pending.push({ ...event, sentTo: [] });
        while (entry.pending.length > MAX_PENDING) {
            const tlsIndex = entry.pending.findIndex(isTlsEvent);
            entry.pending.splice(tlsIndex >= 0 && tlsIndex < entry.pending.length - 1 ? tlsIndex : 0, 1);
        }
    };

    const apply = (url, result) => {
        const entry = state[url];
        if (!entry) return; // eliminada durante el ciclo
        const t = now();
        const at = new Date(t).toISOString();
        entry.last = { ...result, at };

        if (result.ok) {
            const downSince = entry.since || entry.failingSince;
            entry.fails = 0;
            entry.failingSince = null;
            if (entry.up !== true) {
                const wasDown = entry.up === false;
                entry.up = true;
                entry.since = at;
                // Primera vez que se ve (up === null) y está bien: no hace falta avisar.
                if (wasDown) enqueue(entry, { type: 'up', at, result, downtimeMs: downSince ? t - Date.parse(downSince) : null });
                log.info(`CAMBIO: ${displayUrl(url)} -> ONLINE${wasDown ? '' : ' (primera comprobación)'}`);
            }
            return;
        }

        entry.fails += 1;
        if (!entry.failingSince) entry.failingSince = at;
        if (entry.up !== false && entry.fails >= failThreshold) {
            const firstCheck = entry.up === null;
            entry.up = false;
            entry.since = entry.failingSince;
            enqueue(entry, { type: 'down', at, result, firstCheck });
            log.info(`CAMBIO: ${displayUrl(url)} -> OFFLINE (${result.error})`);
        } else if (entry.up !== false) {
            log.debug(`${displayUrl(url)} falla (${entry.fails}/${failThreshold}): ${result.error}`);
        }
    };

    const tlsDue = (target) => {
        const entry = state[target.url];
        if (!entry || !getCertificate || !tlsWarnDays.length || !isHttps(target.url)) return false;
        const { tls } = entry;
        if (!tls) return true;
        if (tls.retryAt) return now() >= Date.parse(tls.retryAt);
        return !tls.checkedAt || now() - Date.parse(tls.checkedAt) >= tlsInterval;
    };

    /** Umbral más urgente alcanzado (tlsWarnDays va de mayor a menor), o null. */
    const tlsLevel = (daysLeft) => {
        const crossed = tlsWarnDays.filter((d) => daysLeft <= d);
        return crossed.length ? crossed[crossed.length - 1] : null;
    };

    /**
     * Registra el certificado leído y encola los avisos que toquen.
     * Los avisos se recuerdan por certificado (por su fecha de caducidad), no por URL: si varios
     * servidores tras la misma URL sirven certificados distintos, cada uno se avisa una vez en
     * cada umbral, sin alternar "caduca"/"renovado" a diario.
     */
    const applyTls = (url, cert) => {
        const entry = state[url];
        const t = now();
        const at = new Date(t).toISOString();
        const prev = entry.tls || {};
        const certs = { ...(prev.certs || {}) };
        // Formato anterior: un único nivel avisado para el último certificado.
        if (!prev.certs && prev.validTo && prev.warnedLevel != null) {
            certs[prev.validTo] = { level: prev.warnedLevel, notified: true };
        }
        const msLeft = Date.parse(cert.validTo) - t;
        const daysLeft = Math.floor(msLeft / DAY);
        const level = tlsLevel(daysLeft);
        const known = Object.keys(certs).sort((a, b) => Date.parse(b) - Date.parse(a));

        if (!certs[cert.validTo]) {
            const latest = known[0];
            const latestRecord = latest ? certs[latest] : null;
            // Renovación: caduca después que el último conocido y sale de su umbral de aviso.
            const renewed = latestRecord && Date.parse(cert.validTo) > Date.parse(latest)
                && (level === null || (latestRecord.level !== null && level > latestRecord.level));
            if (renewed) {
                if (latestRecord.notified) {
                    enqueue(entry, { type: 'tls-renewed', at, validTo: cert.validTo, daysLeft, msLeft });
                    log.info(`TLS: ${displayUrl(url)} renovado, caduca el ${cert.validTo}`);
                }
                // Un certificado de vida corta ya puede estar dentro de un umbral: no se avisa de
                // ese umbral (acaba de renovarse), solo de los siguientes.
                certs[cert.validTo] = { level, notified: false };
            } else {
                // Primer certificado, o uno que no mejora el anterior (otro servidor, certificado
                // corto renovado dentro del mismo umbral...): hereda lo ya avisado.
                certs[cert.validTo] = latestRecord ? { ...latestRecord } : { level: null, notified: false };
            }
        }

        const record = certs[cert.validTo];
        if (level !== null && (record.level === null || level < record.level)) {
            enqueue(entry, { type: 'tls', at, validTo: cert.validTo, daysLeft, msLeft, issuer: cert.issuer });
            record.level = level;
            record.notified = true;
            log.info(`TLS: ${displayUrl(url)} caduca en ${daysLeft} día(s)`);
        }

        // Basta con recordar los últimos certificados vistos.
        const keep = Object.keys(certs).sort((a, b) => Date.parse(b) - Date.parse(a)).slice(0, 4);
        entry.tls = {
            validTo: cert.validTo,
            issuer: cert.issuer || null,
            checkedAt: at,
            retryAt: null,
            lastError: null,
            certs: Object.fromEntries(keep.map((v) => [v, certs[v]])),
        };
    };

    /** Revisa los certificados que tocan. Devuelve true si se ha mirado alguno. */
    const checkTls = async (list) => {
        const due = list.filter(tlsDue);
        if (!due.length) return false;
        const results = await Promise.all(due.map((target) => getCertificate(target.url, { timeout: target.timeout || 10000 })
            .then((cert) => ({ cert }), (err) => ({ err }))));
        due.forEach((target, i) => {
            const entry = state[target.url];
            if (!entry) return; // eliminada mientras tanto
            if (results[i].cert) {
                applyTls(target.url, results[i].cert);
                return;
            }
            const message = results[i].err.message;
            // Se avisa en el log la primera vez; mientras siga fallando, solo en modo detallado.
            const logFn = entry.tls?.lastError ? log.debug : log.warn;
            logFn(`TLS: no se pudo leer el certificado de ${displayUrl(target.url)}: ${message}. Se reintentará en 1 h.`);
            entry.tls = {
                ...(entry.tls || {}), retryAt: new Date(now() + TLS_RETRY_MS).toISOString(), lastError: message,
            };
        });
        return true;
    };

    const hasPending = () => targets.some((t) => state[t.url]?.pending.length);

    /** Entrega las alertas pendientes. Devuelve false si hay que dejarlo para el próximo ciclo. */
    const flushNotifications = async () => {
        for (const target of [...targets]) {
            const entry = state[target.url];
            if (!entry) continue;
            while (entry.pending.length && state[target.url] === entry) {
                const event = entry.pending[0];
                const delivered = await broadcast(alertMessage(target, event, now()), event.sentTo);
                if (!delivered) {
                    // Si Telegram falla, no insistimos con el resto en este ciclo.
                    log.warn(`Alertas pendientes de ${displayUrl(target.url)}: se reintentará en el próximo ciclo.`);
                    return false;
                }
                if (entry.pending[0] === event) entry.pending.shift();
            }
        }
        return true;
    };

    const flushAndPersist = async () => {
        if (!hasPending()) return true;
        const ok = await flushNotifications();
        persist();
        return ok;
    };

    const doCycle = async () => {
        log.debug('--- Iniciando ciclo de comprobación ---');
        const list = [...targets];
        const results = await Promise.all(list.map((target) => check(target)
            .catch((err) => ({ ok: false, status: null, error: err.message, ms: 0 }))));
        list.forEach((target, i) => {
            log.debug(` > ${displayUrl(target.url)}: ${results[i].ok ? 'OK' : 'FALLO'} (${results[i].error || results[i].status})`);
            apply(target.url, results[i]);
        });
        persist(); // las alertas pendientes quedan en disco antes de esperar a Telegram
        // Primero las caídas: la revisión de certificados no debe retrasarlas.
        const delivered = await flushAndPersist();
        if (await checkTls(list)) {
            persist();
            if (delivered) await flushAndPersist();
        }
        await warnSaveFailure();
    };

    /** Ejecuta un ciclo; si ya hay uno en marcha, devuelve ese mismo. */
    const runCycle = () => {
        if (!current) {
            current = doCycle().finally(() => { current = null; });
        }
        return current;
    };

    /**
     * Cambia la lista de monitores (tras /add o /remove). Se aplica al momento: si hay un
     * ciclo en curso, ignora los resultados de las URLs quitadas.
     * Devuelve cuántas alertas pendientes se han descartado con las URLs quitadas.
     */
    const setTargets = async (next) => {
        const keep = new Set(next.map((t) => t.url));
        let droppedAlerts = 0;
        for (const url of urls()) {
            if (keep.has(url)) continue;
            const pending = state[url]?.pending.length || 0;
            if (pending) log.warn(`Se descartan ${pending} alerta(s) sin entregar de ${displayUrl(url)} (monitor eliminado).`);
            droppedAlerts += pending;
        }
        targets = [...next];
        state = loadEntries(null);
        persist();
        return { droppedAlerts };
    };

    /** Antigüedad (ms) de la alerta pendiente más antigua, o 0 si no hay ninguna. */
    const oldestPendingAge = () => {
        const times = targets.flatMap((t) => (state[t.url]?.pending || []).map((p) => Date.parse(p.at)));
        return times.length ? now() - Math.min(...times) : 0;
    };

    const snapshot = () => targets.map((target) => ({ target, url: target.url, entry: state[target.url] }));
    const getTargets = () => [...targets];
    const idle = () => current || Promise.resolve();

    return { init, runCycle, snapshot, idle, oldestPendingAge, setTargets, getTargets, broadcast };
}

module.exports = { createMonitor, migrateEntry };
