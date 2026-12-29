const path = require('path');
// Explícito: dotenv 18 también lee DOTENV_QUIET/DOTENV_OVERRIDE del entorno; así no dependemos de ellos.
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true, override: false });

const { loadConfig } = require('./src/config');
const { createLogger } = require('./src/logger');
const { createChecker } = require('./src/checker');
const { getCertificate } = require('./src/tlscheck');
const { createStore } = require('./src/state');
const { createMonitor } = require('./src/monitor');
const { createTargetsController } = require('./src/targets');
const { createBot } = require('./src/bot');
const { createNotifyServer } = require('./src/notifyServer');
const { formatDuration } = require('./src/format');

let config;
try {
    config = loadConfig();
} catch (err) {
    console.error(`❌ ${err.message}\nRevisa el fichero .env (tienes un ejemplo en .env.example).`);
    process.exit(1);
}

const log = createLogger({ verbose: config.verbose });
config.warnings.forEach((w) => log.warn(w));

process.on('unhandledRejection', (err) => log.error('Promesa rechazada sin capturar:', err));
process.on('uncaughtException', (err) => {
    log.error('Excepción no capturada, saliendo para que PM2 reinicie:', err);
    process.exit(1);
});

const check = createChecker({ timeout: config.timeout });
const telegram = createBot({
    token: config.botToken,
    adminIds: config.adminIds,
    log,
    getMonitor: () => monitor,
    getTargetsController: () => targetsController,
    telegramOptions: config.telegramApiRoot ? { apiRoot: config.telegramApiRoot } : undefined,
});
const monitor = createMonitor({
    targets: config.targets,
    recipients: config.recipients,
    check,
    getCertificate,
    notify: telegram.send,
    store: createStore(config.dbFile, log),
    failThreshold: config.failThreshold,
    tlsWarnDays: config.tlsWarnDays,
    log,
});
const targetsController = createTargetsController({
    file: config.monitorsFile,
    monitor,
    source: config.targetsSource,
    log,
});

const notifyServer = config.notifyPort ? createNotifyServer({
    port: config.notifyPort,
    token: config.notifyToken,
    adminIds: config.adminIds,
    send: telegram.send,
    log,
}) : null;

let timer = null;
let stopping = false;

/** El receptor es un extra: si no puede arrancar (p. ej. puerto ocupado), se sigue monitorizando. */
const startNotifyServer = async () => {
    if (!notifyServer) return;
    try {
        const { address, port } = await notifyServer.start();
        log.info(`Receptor de notificaciones locales en http://${address}:${port}/notify.`);
    } catch (err) {
        log.error(`No se pudo arrancar el receptor de notificaciones locales (${err.message}); la monitorización sigue activa.`);
    }
};

const heartbeat = async () => {
    if (!config.heartbeatUrl) return;
    // Si hace tiempo que no se pueden entregar alertas, el bot no está "sano": no damos señal
    // de vida para que el servicio de heartbeat avise.
    const stale = monitor.oldestPendingAge();
    if (stale > 3 * config.interval) {
        log.warn(`Heartbeat omitido: hay alertas sin entregar desde hace ${formatDuration(stale)}.`);
        return;
    }
    const r = await check(config.heartbeatUrl);
    if (!r.ok) log.warn(`Heartbeat fallido: ${r.error}`);
};

const tick = async () => {
    try {
        await monitor.runCycle();
        await heartbeat();
    } catch (err) {
        log.error('Error en el ciclo:', err);
    }
    if (!stopping) timer = setTimeout(tick, config.interval);
};

const main = async () => {
    await monitor.init();
    const tls = config.tlsWarnDays.length ? `aviso TLS a ${config.tlsWarnDays.join('/')} días` : 'aviso TLS desactivado';
    log.info(`Monitor iniciado: ${config.targets.length} URL(s) de ${config.targetsSource} cada ${formatDuration(config.interval)}, `
        + `alerta tras ${config.failThreshold} fallo(s) seguidos, ${tls}, ${config.recipients.length} destinatario(s). `
        + `Verbose: ${config.verbose}`);
    telegram.start();
    await startNotifyServer();
    monitor.broadcast(`🚀 <b>Monitor iniciado</b>\nVigilando ${config.targets.length} URL(s) cada ${formatDuration(config.interval)}.`)
        .then((ok) => { if (!ok) log.warn('El aviso de arranque no llegó a todos los chats (no se reintenta).'); })
        .catch((err) => log.error('No se pudo enviar el aviso de arranque:', err.message));
    await tick();
};

const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log.info(`Recibido ${signal}, cerrando...`);
    clearTimeout(timer);
    telegram.stop(signal);
    // Deja terminar el ciclo en curso y las notificaciones locales aceptadas (como mucho 5 s)
    // para no perder alertas ni estado.
    await Promise.race([
        Promise.allSettled([monitor.idle(), notifyServer?.close()]),
        new Promise((r) => setTimeout(r, 5000)),
    ]);
    process.exit(0);
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err) => {
    log.error('Error al arrancar:', err);
    process.exit(1);
});
