const fs = require('fs');
const path = require('path');
const { parseTargets, loadTargetsFile } = require('./targets');

const ROOT = path.join(__dirname, '..');

const DEFAULTS = {
    CHECK_INTERVAL: 60000,
    REQUEST_TIMEOUT: 10000,
    FAIL_THRESHOLD: 2,
};
const DEFAULT_TLS_WARN_DAYS = [14, 3];
const MIN_INTERVAL = 5000;
const MIN_NOTIFY_TOKEN = 32;

const parseIntStrict = (value) => (/^-?\d+$/.test(String(value).trim()) ? Number(value) : NaN);
const splitList = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Lee y valida la configuración. Lanza un Error con TODOS los problemas encontrados
 * para que el arranque falle de forma clara en vez de quedarse "mudo".
 *
 * Los monitores salen de monitors.json si existe (permite opciones por URL y /add, /remove);
 * si no, de la variable URLS.
 */
function loadConfig(env = process.env) {
    const errors = [];
    const warnings = [];

    const botToken = (env.BOT_TOKEN || '').trim();
    if (!/^\d+:[\w-]{20,}$/.test(botToken)) {
        errors.push('BOT_TOKEN falta o no tiene el formato "123456:ABC..." de @BotFather.');
    }

    // Administradores: pueden usar los comandos (en privado) y reciben las alertas.
    const adminSource = env.ADMIN_IDS != null && env.ADMIN_IDS.trim() !== '' ? 'ADMIN_IDS' : 'ADMIN_ID';
    const adminIds = [];
    for (const raw of splitList(env[adminSource])) {
        const id = parseIntStrict(raw);
        if (!Number.isSafeInteger(id) || id <= 0) errors.push(`${adminSource}: "${raw}" no es un ID numérico de usuario (obtenlo con @userinfobot).`);
        else if (!adminIds.includes(id)) adminIds.push(id);
    }
    if (!adminIds.length && !errors.some((e) => e.startsWith(adminSource))) {
        errors.push('ADMIN_IDS falta: indica al menos un ID de usuario administrador (obtenlo con @userinfobot).');
    }

    // Chats adicionales que solo reciben alertas (grupos, canales...).
    const alertChatIds = [];
    for (const raw of splitList(env.ALERT_CHAT_IDS)) {
        const id = parseIntStrict(raw);
        if (!Number.isSafeInteger(id) || id === 0) errors.push(`ALERT_CHAT_IDS: "${raw}" no es un ID de chat numérico.`);
        else if (!adminIds.includes(id) && !alertChatIds.includes(id)) alertChatIds.push(id);
    }

    const intOption = (name, min) => {
        if (env[name] === undefined || env[name].trim() === '') return DEFAULTS[name];
        const value = parseIntStrict(env[name]);
        if (!Number.isSafeInteger(value) || value < min) {
            errors.push(`${name} debe ser un entero >= ${min} (valor actual: "${env[name]}").`);
            return DEFAULTS[name];
        }
        return value;
    };

    const interval = intOption('CHECK_INTERVAL', MIN_INTERVAL);
    const timeout = intOption('REQUEST_TIMEOUT', 1000);
    const failThreshold = intOption('FAIL_THRESHOLD', 1);

    let tlsWarnDays = DEFAULT_TLS_WARN_DAYS;
    if (env.TLS_WARN_DAYS != null && env.TLS_WARN_DAYS.trim() !== '') {
        const days = splitList(env.TLS_WARN_DAYS).map(parseIntStrict);
        if (days.length === 1 && days[0] === 0) {
            tlsWarnDays = [];
        } else if (!days.length || !days.every((d) => Number.isSafeInteger(d) && d > 0 && d <= 365)) {
            errors.push(`TLS_WARN_DAYS debe ser una lista de días (1-365) separados por comas, o 0 para desactivar (valor actual: "${env.TLS_WARN_DAYS}").`);
        } else {
            tlsWarnDays = [...new Set(days)].sort((a, b) => b - a);
        }
    }

    const urlOption = (name) => {
        const value = (env[name] || '').trim() || null;
        if (value && !/^https?:\/\/[^/\s]+/.test(value)) errors.push(`${name} no es una URL http(s) válida: "${value}".`);
        return value;
    };
    const heartbeatUrl = urlOption('HEARTBEAT_URL');
    const telegramApiRoot = urlOption('TELEGRAM_API_ROOT');

    // Receptor local de notificaciones: desactivado salvo que se indique NOTIFY_PORT.
    // El token nunca se incluye en los mensajes de error.
    const rawNotifyPort = (env.NOTIFY_PORT || '').trim();
    const rawNotifyToken = (env.NOTIFY_TOKEN || '').trim();
    let notifyPort = null;
    let notifyToken = null;
    if (rawNotifyPort) {
        notifyPort = parseIntStrict(rawNotifyPort);
        if (!(notifyPort >= 1024 && notifyPort <= 65535)) {
            errors.push(`NOTIFY_PORT debe ser un entero entre 1024 y 65535 (valor actual: "${env.NOTIFY_PORT}").`);
        }
        notifyToken = rawNotifyToken;
        if (!notifyToken) {
            errors.push('NOTIFY_TOKEN falta: es obligatorio si se define NOTIFY_PORT.');
        } else if (notifyToken.length < MIN_NOTIFY_TOKEN) {
            errors.push(`NOTIFY_TOKEN debe tener al menos ${MIN_NOTIFY_TOKEN} caracteres.`);
        } else if (!/^[\x21-\x7e]+$/.test(notifyToken)) {
            errors.push('NOTIFY_TOKEN solo puede contener caracteres ASCII imprimibles, sin espacios (viaja en una cabecera HTTP).');
        }
    } else if (rawNotifyToken) {
        warnings.push('NOTIFY_TOKEN se ignora: falta NOTIFY_PORT, así que el receptor de notificaciones locales está desactivado.');
    }

    const dataDir = path.resolve(ROOT, (env.DATA_DIR || '').trim() || '.');
    const monitorsFile = path.resolve(dataDir, (env.MONITORS_FILE || '').trim() || 'monitors.json');
    for (const dir of new Set([dataDir, path.dirname(monitorsFile)])) {
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch (err) {
            errors.push(`No se puede crear la carpeta de datos ${dir}: ${err.message}`);
        }
    }

    let targets = [];
    let targetsSource = 'URLS';
    try {
        const fromFile = loadTargetsFile(monitorsFile);
        if (fromFile) {
            targets = fromFile;
            targetsSource = monitorsFile;
            if (splitList(env.URLS).length) warnings.push(`Se usa ${monitorsFile}; la variable URLS se ignora.`);
        }
    } catch (err) {
        errors.push(err.message);
        targetsSource = monitorsFile;
    }
    if (targetsSource === 'URLS') {
        const list = splitList(env.URLS);
        if (!list.length) errors.push(`URLS está vacía y no existe ${monitorsFile}: indica al menos una URL.`);
        const parsed = parseTargets(list, { ignoreDuplicates: true });
        errors.push(...parsed.errors.map((e) => `URLS, ${e}`));
        targets = parsed.targets;
    }

    if (errors.length) {
        const err = new Error(`Configuración inválida:\n - ${errors.join('\n - ')}`);
        err.configErrors = errors;
        throw err;
    }

    return {
        botToken,
        adminIds,
        alertChatIds,
        recipients: [...adminIds, ...alertChatIds],
        targets,
        targetsSource,
        monitorsFile,
        interval,
        timeout,
        failThreshold,
        tlsWarnDays,
        heartbeatUrl,
        telegramApiRoot,
        notifyPort,
        notifyToken,
        verbose: env.VERBOSE === 'true',
        dataDir,
        dbFile: path.join(dataDir, 'monitor_db.json'),
        warnings,
    };
}

module.exports = { loadConfig, ROOT, MIN_INTERVAL };
