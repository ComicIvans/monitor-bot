const { Telegraf } = require('telegraf');
const { statusReport, statusBlock, targetList, targetLabel, escapeHtml } = require('./format');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** Si el polling aguanta este tiempo, se considera una conexión sana y se reinicia la espera. */
const HEALTHY_RUN_MS = 60000;

const COMMANDS = [
    { command: 'status', description: 'Comprobar ahora todas las URLs' },
    { command: 'list', description: 'Ver los monitores configurados' },
    { command: 'add', description: 'Añadir una URL: /add https://... [nombre]' },
    { command: 'remove', description: 'Quitar un monitor: /remove <número o URL>' },
    { command: 'help', description: 'Ayuda' },
];

const HELP = [
    '🤖 <b>Monitor de URLs</b>',
    '',
    '/status — comprueba ahora todas las URLs',
    '/list — muestra los monitores con su número',
    '/add <code>https://ejemplo.com</code> [nombre] — añade una URL',
    '/remove <code>3</code> o <code>/remove https://ejemplo.com</code> — quita un monitor',
    '',
    'Opciones avanzadas por URL (código esperado, palabra clave, timeout, método): edita <code>monitors.json</code>.',
].join('\n');

/** Explica los errores típicos de Telegram al enviar. */
const explainSendError = (err) => {
    const code = err.response?.error_code;
    if (code === 400 && /chat not found/i.test(err.message)) {
        return `${err.message} → revisa el ID y que el chat haya hablado con el bot (/start) o que el bot esté en el grupo.`;
    }
    const migrateTo = err.response?.parameters?.migrate_to_chat_id;
    if (migrateTo) return `${err.message} → el grupo ahora es un supergrupo: cambia su ID por ${migrateTo} en ALERT_CHAT_IDS.`;
    if (code === 403) return `${err.message} → el bot está bloqueado o fuera del chat.`;
    if (code === 401) return `${err.message} → BOT_TOKEN no es válido.`;
    if (code === 409) return `${err.message} → hay otra instancia del bot usando el mismo token.`;
    return err.message;
};

/** Errores que no se arreglan reintentando el mismo mensaje en el mismo chat. */
const isPermanent = (err) => [400, 403].includes(err.response?.error_code);

/** Errores del chat (no del mensaje): otro chat sí podría recibirlo, y este quizá más adelante. */
const isChatProblem = (err) => err.response?.error_code === 403
    || Boolean(err.response?.parameters?.migrate_to_chat_id)
    || (err.response?.error_code === 400 && /chat not found|user not found|chat_id is empty|peer_id_invalid|kicked|deactivated|not enough rights|have no rights/i.test(err.message));

const commandArgs = (ctx) => (ctx.message?.text || '').trim().split(/\s+/).slice(1);

function createBot({
    token, adminIds, log, getMonitor, getTargetsController, telegramOptions, retryDelay = 5000, sendTimeout = 15000,
}) {
    const bot = new Telegraf(token, telegramOptions ? { telegram: telegramOptions } : {});
    let stopping = false;
    let pollingPromise = null;
    // bot.launch() pide getMe, avisa (onLaunch), borra el webhook y solo entonces arranca el
    // polling: un stop() en medio no tiene nada que parar y el polling arrancaría después igualmente.
    const startPolling = bot.startPolling.bind(bot);
    bot.startPolling = (...args) => (stopping ? Promise.resolve() : startPolling(...args));
    // Último /list mostrado en cada chat: "/remove 3" se refiere a lo que el usuario vio,
    // aunque la lista haya cambiado después.
    const shownLists = new Map();

    /** Envía con un límite de tiempo: un Telegram colgado no debe bloquear el monitor. */
    const send = (chatId, text) => bot.telegram.callApi('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
    }, { signal: AbortSignal.timeout(sendTimeout) }).catch((err) => {
        err.permanent = isPermanent(err);
        err.chatProblem = isChatProblem(err);
        err.message = explainSendError(err);
        throw err;
    });

    const reply = (ctx, text) => ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });

    /** Responde con varios mensajes; el primero sustituye al "⏳" si se puede. */
    const replyPages = async (ctx, placeholder, pages) => {
        const [first, ...rest] = pages;
        await ctx.telegram.editMessageText(ctx.chat.id, placeholder.message_id, undefined, first, { parse_mode: 'HTML' })
            .catch(() => reply(ctx, first));
        for (const page of rest) await reply(ctx, page);
    };

    // Solo los administradores, y solo en chat privado (para no publicar las URLs en grupos).
    bot.use((ctx, next) => {
        if (ctx.chat?.type === 'private' && adminIds.includes(ctx.from?.id)) return next();
        log.debug(`Ignorado update de ${ctx.from?.id ?? 'desconocido'} en chat ${ctx.chat?.type ?? '-'}`);
        return undefined;
    });

    bot.start((ctx) => reply(ctx, HELP));
    bot.help((ctx) => reply(ctx, HELP));

    bot.command('status', async (ctx) => {
        const placeholder = await ctx.reply('⏳ Comprobando...');
        // No bloqueamos el handler: el informe se envía cuando termine el ciclo.
        getMonitor().runCycle()
            .then(() => replyPages(ctx, placeholder, statusReport(getMonitor().snapshot())))
            .catch((err) => {
                log.error('Error en /status:', err.message);
                return ctx.reply(`❌ Error al comprobar: ${err.message}`).catch(() => {});
            });
    });

    bot.command('list', async (ctx) => {
        const snapshot = getMonitor().snapshot();
        shownLists.set(ctx.chat.id, snapshot.map((item) => item.url));
        const pages = targetList(snapshot, { source: getTargetsController().source() });
        for (const page of pages) await reply(ctx, page);
    });

    bot.command('add', async (ctx) => {
        const [url, ...nameParts] = commandArgs(ctx);
        if (!url) return reply(ctx, 'Uso: /add <code>https://ejemplo.com</code> [nombre]');
        const input = { url };
        if (nameParts.length) input.name = nameParts.join(' ');
        let added;
        try {
            added = await getTargetsController().add(input);
        } catch (err) {
            if (!err.userError) log.error('Error en /add:', err.message);
            return reply(ctx, `❌ No se pudo añadir: ${escapeHtml(err.message)}`);
        }
        const { target, createdFile } = added;
        const placeholder = await reply(ctx, `✅ Añadido ${targetLabel(target)}${createdFile
            ? '\n<i>He creado monitors.json con todas las URLs: a partir de ahora se usa ese fichero y la variable URLS se ignora.</i>'
            : ''}\n⏳ Comprobando todas las URLs...`);
        // Un ciclo ya en marcha no incluye la URL nueva: se espera a que acabe y se lanza otro.
        getMonitor().idle().catch(() => {})
            .then(() => getMonitor().runCycle())
            .then(() => {
                const item = getMonitor().snapshot().find((s) => s.url === target.url);
                if (!item) return undefined; // eliminado mientras tanto
                return ctx.telegram.editMessageText(ctx.chat.id, placeholder.message_id, undefined,
                    `✅ Añadido\n\n${statusBlock(item)}`, { parse_mode: 'HTML' });
            })
            .catch((err) => log.error('Error comprobando tras /add:', err.message));
        return undefined;
    });

    bot.command('remove', async (ctx) => {
        const [ref] = commandArgs(ctx);
        if (!ref) return reply(ctx, 'Uso: /remove <code>número</code> (de /list) o /remove <code>https://ejemplo.com</code>');
        let target = ref;
        if (/^\d+$/.test(ref) && shownLists.has(ctx.chat.id)) {
            const shown = shownLists.get(ctx.chat.id);
            const n = Number(ref);
            if (n < 1 || n > shown.length) {
                return reply(ctx, `❌ No se pudo eliminar: en el último /list los números van del 1 al ${shown.length}.`);
            }
            target = shown[n - 1];
        }
        let removed;
        try {
            removed = await getTargetsController().remove(target);
        } catch (err) {
            if (!err.userError) log.error('Error en /remove:', err.message);
            return reply(ctx, `❌ No se pudo eliminar: ${escapeHtml(err.message)}`);
        }
        const notes = [];
        if (removed.droppedAlerts) notes.push(`Se han descartado ${removed.droppedAlerts} alerta(s) suya(s) que aún no se habían entregado.`);
        if (removed.createdFile) notes.push('He creado monitors.json: a partir de ahora se usa ese fichero y la variable URLS se ignora.');
        return reply(ctx, `🗑️ Eliminado ${targetLabel(removed.target)}${notes.map((n) => `\n<i>${n}</i>`).join('')}`);
    });

    // Sin esto, cualquier error en un handler para el polling para siempre.
    bot.catch((err, ctx) => log.error(`Error procesando update ${ctx?.updateType ?? ''}:`, err.message));

    /** Arranca el polling y lo relanza con espera creciente si se cae. */
    const start = () => {
        pollingPromise = (async () => {
            let delay = retryDelay;
            let first = true;
            let commandsSet = false;
            while (!stopping) {
                const startedAt = Date.now();
                try {
                    // Solo descartamos updates antiguos en el primer arranque; en las reconexiones
                    // se conservan los comandos enviados mientras tanto.
                    await bot.launch({ dropPendingUpdates: first }, () => {
                        if (first) log.info(`Conectado a Telegram como @${bot.botInfo?.username}.`);
                        else log.info('Relanzando el polling de Telegram.');
                        first = false;
                        if (!commandsSet) {
                            bot.telegram.setMyCommands(COMMANDS)
                                .then(() => { commandsSet = true; })
                                .catch((err) => log.warn('setMyCommands:', err.message));
                        }
                    });
                    if (stopping) return;
                    log.warn('El polling de Telegram se detuvo inesperadamente.');
                } catch (err) {
                    if (stopping) return;
                    log.error(`Telegram no responde (${explainSendError(err)}). Reintento en ${Math.round(delay / 1000)} s; la monitorización sigue activa.`);
                }
                if (Date.now() - startedAt >= HEALTHY_RUN_MS) delay = retryDelay;
                await sleep(delay);
                delay = Math.min(delay * 2, 5 * 60 * 1000);
            }
        })();
        return pollingPromise;
    };

    const stop = (reason) => {
        stopping = true;
        try { bot.stop(reason); } catch { /* no estaba en marcha */ }
    };

    return { bot, send, start, stop };
}

module.exports = { createBot, explainSendError, isChatProblem, COMMANDS };
