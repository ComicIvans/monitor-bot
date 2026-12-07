const escapeHtml = (s) => String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** Quita usuario/contraseña de la URL para no filtrarlos en logs ni en Telegram. */
const displayUrl = (url) => {
    try {
        const u = new URL(url);
        if (!u.username && !u.password) return url;
        u.username = '';
        u.password = '';
        return u.toString();
    } catch {
        return url;
    }
};

const formatDuration = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '?';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min ${s % 60} s`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h ${m % 60} min`;
    return `${Math.floor(h / 24)} d ${h % 24} h`;
};

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

/** Fecha y hora (UTC) de un ISO: "2026-12-20 14:05 UTC". */
const formatDateTime = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '?' : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

/** Tiempo que falta hasta la caducidad: en horas si es menos de un día. */
const timeLeft = ({ msLeft, daysLeft }) => {
    if (msLeft == null) return daysLeft === 0 ? 'hoy' : `en ${daysLeft} día(s)`;
    if (msLeft < HOUR) return 'en menos de 1 h';
    if (msLeft < DAY) return `en ${Math.floor(msLeft / HOUR)} h`;
    return `en ${Math.floor(msLeft / DAY)} día(s)`;
};

const describeResult = (r) => {
    if (!r) return 'sin datos';
    if (r.ok) return `HTTP ${r.status} en ${r.ms} ms`;
    return r.error;
};

const truncate = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Cabecera de un monitor: nombre (si tiene) + URL. Acepta un objetivo o una URL. */
const targetLabel = (target, { maxUrl = 2000 } = {}) => {
    const t = typeof target === 'string' ? { url: target } : target;
    const url = `<code>${escapeHtml(truncate(displayUrl(t.url), maxUrl))}</code>`;
    return t.name ? `<b>${escapeHtml(t.name)}</b> · ${url}` : url;
};

/** Mensaje de alerta (HTML de Telegram) para un evento pendiente. */
function alertMessage(target, event, now = Date.now()) {
    const label = targetLabel(target);
    let lines;
    switch (event.type) {
        case 'down':
            lines = ['🔴 <b>OFFLINE</b>', label, `Motivo: ${escapeHtml(describeResult(event.result))}`];
            if (event.firstCheck) lines.push('<i>(caída desde la primera comprobación)</i>');
            break;
        case 'up':
            lines = ['🟢 <b>ONLINE</b>', label, `Respuesta: ${escapeHtml(describeResult(event.result))}`];
            if (event.downtimeMs != null) lines.push(`Caída durante: ${formatDuration(event.downtimeMs)}`);
            break;
        case 'tls':
            lines = (event.msLeft ?? event.daysLeft) < 0
                ? ['⛔ <b>Certificado TLS caducado</b>', label, `Caducó el ${formatDateTime(event.validTo)}`]
                : ['🔒 <b>Certificado TLS a punto de caducar</b>', label,
                    `Caduca el ${formatDateTime(event.validTo)} (${timeLeft(event)})`];
            if (event.issuer) lines.push(`Emisor: ${escapeHtml(event.issuer)}`);
            break;
        case 'tls-renewed':
            lines = ['✅ <b>Certificado TLS renovado</b>', label, `Nueva caducidad: ${formatDateTime(event.validTo)} (${timeLeft(event)})`];
            break;
        default:
            lines = [`ℹ️ ${escapeHtml(event.type)}`, label];
    }
    // Si la alerta se envía con retraso (Telegram no estaba disponible), decimos cuándo pasó.
    const delay = event.at ? now - Date.parse(event.at) : 0;
    if (delay > 60000) lines.push(`<i>Detectado hace ${formatDuration(delay)} (${escapeHtml(event.at)})</i>`);
    return lines.join('\n');
}

const STATUS_EMOJI = (entry) => {
    if (!entry || entry.up === null) return entry?.fails ? '🟡' : '❔';
    if (entry.up === false) return '🔴';
    return entry.fails > 0 ? '🟡' : '🟢';
};

const tlsSummary = (entry, now) => {
    const tls = entry?.tls;
    if (!tls) return '';
    const error = tls.lastError ? ` · ⚠️ TLS: ${escapeHtml(truncate(tls.lastError, 80))}` : '';
    if (!tls.validTo) return error;
    const ms = Date.parse(tls.validTo) - now;
    let left;
    if (ms < 0) left = ' · ⛔ certificado caducado';
    else if (ms < DAY) left = ` · 🔒 ${Math.floor(ms / HOUR)} h`;
    else left = ` · 🔒 ${Math.floor(ms / DAY)} d`;
    return left + error;
};

/** Junta bloques en mensajes que no superen `maxLength`. */
function paginate(header, blocks, footer, maxLength) {
    const messages = [];
    let current = header;
    let hasBlock = false;
    for (const block of blocks) {
        if (hasBlock && current.length + block.length + 1 > maxLength) {
            messages.push(current);
            current = '';
        }
        current += current ? `\n${block}` : block;
        hasBlock = true;
    }
    if (footer) {
        if (current.length + footer.length > maxLength) {
            messages.push(current);
            current = footer.trimStart();
        } else {
            current += footer;
        }
    }
    messages.push(current);
    return messages;
}

/** Bloque de un monitor en /status: estado, nombre/URL y último resultado. */
const statusBlock = ({ target, url, entry }, { maxUrl = 2000, now = Date.now() } = {}) =>
    `${STATUS_EMOJI(entry)} ${targetLabel(target || url, { maxUrl })}\n    ${escapeHtml(describeResult(entry?.last))}${tlsSummary(entry, now)}`;

/** Informe de /status. Devuelve una lista de mensajes que caben en el límite de Telegram. */
function statusReport(snapshot, { maxLength = 4000, now = Date.now() } = {}) {
    const maxUrl = Math.max(50, Math.floor(maxLength / 2));
    const blocks = snapshot.map((item) => statusBlock(item, { maxUrl, now }));
    return paginate('📊 <b>Estado actual</b>\n', blocks,
        '\n\n🟢 online · 🔴 offline · 🟡 fallando (sin confirmar) · ❔ sin datos', maxLength);
}

/** Listado de /list con las opciones de cada monitor. */
function targetList(snapshot, { maxLength = 4000, source = null } = {}) {
    const maxUrl = Math.max(50, Math.floor(maxLength / 2));
    const blocks = snapshot.map(({ target, entry }, i) => {
        const opts = [];
        if (target.method && target.method !== 'GET') opts.push(target.method);
        if (target.expectStatus) opts.push(`espera ${target.expectStatus.join('/')}`);
        if (target.keyword) opts.push(`contiene "${escapeHtml(truncate(target.keyword, 40))}"`);
        if (target.timeout) opts.push(`timeout ${target.timeout / 1000} s`);
        return `${i + 1}. ${STATUS_EMOJI(entry)} ${targetLabel(target, { maxUrl })}${opts.length ? `\n    ${opts.join(' · ')}` : ''}`;
    });
    const footer = source ? `\n\n<i>Origen: ${escapeHtml(source)}</i>` : '';
    return paginate(`📋 <b>Monitores (${snapshot.length})</b>\n`, blocks, footer, maxLength);
}

module.exports = {
    escapeHtml, displayUrl, formatDuration, alertMessage, statusReport, statusBlock, targetList, targetLabel,
};
