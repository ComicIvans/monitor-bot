# Telegram Web Monitor Bot

Bot de Telegram en Node.js que monitoriza el estado (uptime) de una lista de sitios web y avisa cuando cambian de estado (online/offline) o cuando su certificado TLS está a punto de caducar.

## 🚀 Características

* **Monitorización periódica:** todas las URLs se comprueban en paralelo, cada intervalo configurable.
* **Sin falsos positivos:** una URL solo se da por caída tras `FAIL_THRESHOLD` fallos seguidos.
* **Comprobaciones a medida:** por URL se puede fijar el código HTTP esperado, una palabra clave que debe aparecer en la respuesta, el timeout y el método (`GET`/`HEAD`).
* **Alertas útiles:** indican el motivo (código HTTP, conexión rechazada, DNS, timeout, certificado TLS, palabra clave ausente…), el tiempo de respuesta y cuánto duró la caída.
* **Caducidad de certificados:** una vez al día revisa el certificado TLS de las URLs `https` y avisa a los 14 y 3 días de que caduque (configurable), una sola vez por umbral y certificado, y cuando se renueva tras un aviso. Si hay varios servidores con certificados distintos tras la misma URL, no alterna avisos.
* **Gestión desde Telegram:** `/add`, `/remove` y `/list` para cambiar las URLs sin tocar el servidor.
* **Varios destinatarios:** varios administradores y chats (grupos, canales) que solo reciben alertas.
* **Alertas fiables:** si Telegram no está disponible, las alertas quedan en cola y se reintentan en cada ciclo, en orden y también tras reiniciar. Si llegan con retraso, indican cuándo ocurrió el cambio. Un Telegram que no responde no bloquea las comprobaciones (cada envío tiene un límite de 15 s).
* **Persistencia:** el estado se guarda en `monitor_db.json` con escritura atómica para que un reinicio no provoque avisos falsos. Si el fichero se corrompe, se guarda una copia y el bot avisa en el log.
* **Resiliencia:** cada comprobación tiene un límite de tiempo total y no descarga el cuerpo de la respuesta (salvo para buscar la palabra clave, como mucho 1 MB), así que ni un endpoint lento ni uno enorme pueden bloquear el monitor. Si Telegram se cae, el bot se reconecta solo.
* **Configuración validada:** si falta algo o tiene un valor incorrecto, el bot no arranca y explica qué falla.
* **Heartbeat opcional:** llama a una URL (p. ej. [healthchecks.io](https://healthchecks.io)) tras cada ciclo para que te enteres si el propio bot deja de funcionar. También deja de llamarla si hay alertas sin poder entregarse durante más de 3 ciclos.
* **Notificaciones locales (opcional):** otros servicios de la misma máquina pueden enviar avisos a los administradores por HTTP, solo en loopback y con token.
* **Seguridad:** solo responde a los administradores y solo en chat privado. Las credenciales incluidas en las URLs (`usuario:contraseña@`) no aparecen en mensajes ni logs.

## 📋 Requisitos

* Node.js 22 o superior (se prueba con 22, 24 y 26)
* pnpm 12 (la versión exacta está en `packageManager` de `package.json`). Instálalo con `npm install -g pnpm`. Con pnpm 10 u 11 ya instalado no hace falta: descarga y usa solo la versión de `packageManager`. Con pnpm 9 o anterior, actualízalo antes (`npm install -g pnpm@latest`). También vale `corepack enable` si tu Node trae Corepack 0.34.5 o posterior (Node ≥ 22.22.1 o ≥ 24.12.0; si no, antes `npm install -g corepack@latest`). Node 25+ ya no incluye Corepack.
* PM2 o Docker (para producción)

pnpm 11+ no instala paquetes publicados hace menos de un día (`minimumReleaseAge`), como protección frente a paquetes comprometidos. Si `pnpm install` falla con `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` tras actualizar dependencias, espera un día o regenera el lockfile (`pnpm clean --lockfile && pnpm install`) para que elija una versión anterior. Lo mismo puede pasar en el CI con los PR de seguridad de Dependabot: relánzalo cuando los paquetes del error cumplan 24 h (no regeneres el lockfile, o podrías perder la versión parcheada).

## 🛠️ Instalación

1.  **Clonar y dependencias:**
    ```bash
    git clone https://github.com/ComicIvans/monitor-bot.git
    cd monitor-bot
    pnpm install --frozen-lockfile
    ```

2.  **Configuración:** copia el ejemplo y edítalo.
    ```bash
    cp .env.example .env
    ```

    | Variable | Obligatoria | Por defecto | Descripción |
    | --- | --- | --- | --- |
    | `BOT_TOKEN` | Sí | | Token obtenido de @BotFather. |
    | `ADMIN_IDS` | Sí | | IDs de usuario de los administradores, separados por comas (obtenlos con @userinfobot). Usan los comandos y reciben las alertas. Cada uno debe abrir el chat con el bot y pulsar `/start`. También se acepta el nombre antiguo `ADMIN_ID`. |
    | `ALERT_CHAT_IDS` | No | | Chats que solo reciben alertas (grupos, canales). El bot debe estar en ellos. |
    | `URLS` | Sí, si no hay `monitors.json` | | URLs `http(s)://` separadas por comas. Los espacios y duplicados se ignoran. |
    | `CHECK_INTERVAL` | No | `60000` | Milisegundos entre ciclos (mínimo `5000`). |
    | `REQUEST_TIMEOUT` | No | `10000` | Tiempo máximo de cada comprobación, en milisegundos. |
    | `FAIL_THRESHOLD` | No | `2` | Fallos seguidos para dar una URL por caída (`1` = avisar al primer fallo). |
    | `TLS_WARN_DAYS` | No | `14,3` | Días antes de la caducidad del certificado en los que avisar. `0` lo desactiva. |
    | `DATA_DIR` | No | carpeta del proyecto | Dónde se guardan `monitor_db.json` y `monitors.json`. |
    | `HEARTBEAT_URL` | No | | URL a la que se hace una petición tras cada ciclo. |
    | `TELEGRAM_API_ROOT` | No | `https://api.telegram.org` | Servidor Bot API propio, si usas uno. |
    | `NOTIFY_PORT` | No | | Puerto (`1024`-`65535`) del [receptor de notificaciones locales](#-notificaciones-locales). Vacío = desactivado. |
    | `NOTIFY_TOKEN` | Sí, si hay `NOTIFY_PORT` | | Token que deben enviar los servicios locales: mínimo 32 caracteres ASCII, sin espacios. Sin `NOTIFY_PORT` se ignora con un aviso en el log. |
    | `VERBOSE` | No | `false` | `true` para ver el detalle de cada comprobación en el log. |

    Por defecto, una URL se considera **online** si responde con un código 2xx (tras seguir hasta 5 redirecciones). Cualquier otro código, incluidos 401 y 403, cuenta como caída, salvo que indiques otros en `expectStatus`.

3.  **Opciones por URL (opcional):** crea `monitors.json` en `DATA_DIR` (tienes un ejemplo en `monitors.example.json`). Si existe, se usa en lugar de `URLS`.

    ```json
    {
      "monitors": [
        "https://miservidor1.com",
        { "url": "https://api.miweb.com/health", "name": "API", "expectStatus": [200], "keyword": "\"status\":\"ok\"", "timeout": 5000 },
        { "url": "https://intranet.miweb.com", "expectStatus": [200, 401], "method": "HEAD" }
      ]
    }
    ```

    | Campo | Descripción |
    | --- | --- |
    | `url` | Obligatorio. URL `http(s)://`. |
    | `name` | Nombre que aparece en las alertas (hasta 64 caracteres). |
    | `expectStatus` | Código o lista de códigos que se consideran correctos. Si incluye un 3xx, no se siguen las redirecciones. |
    | `keyword` | Texto que debe aparecer en la respuesta (se leen como mucho 1 MB; se respeta el `charset` de la respuesta). |
    | `timeout` | Tiempo máximo en milisegundos para esta URL (1000-120000). |
    | `method` | `GET` (por defecto) o `HEAD`. `HEAD` no se puede combinar con `keyword`. |

    Si `monitors.json` tiene algún error, el bot no arranca y lo explica.

4.  **Probar:**
    ```bash
    pnpm start
    pnpm test
    pnpm lint
    ```

## ⚙️ Despliegue con PM2

El proyecto incluye un `ecosystem.config.js` que fija el directorio de trabajo, guarda los logs en `logs/` y reinicia con espera creciente si el proceso cae.

1.  **Iniciar servicio:**
    ```bash
    pm2 start ecosystem.config.js
    ```

2.  **Hacer persistente al reinicio del servidor:**
    ```bash
    pm2 save
    pm2 startup
    ```

3.  **Rotación de logs (recomendado):**
    ```bash
    pm2 install pm2-logrotate
    ```

## 🐳 Despliegue con Docker

```bash
cp .env.example .env   # y edítalo
docker compose up -d --build
docker compose logs -f
```

La imagen usa Node 26 sobre Debian (`node:26-trixie-slim`), que funciona en cualquier servidor x64 o ARM. No se usa Alpine porque Node 26 solo la soporta con kernel 6.12 o superior en el host. pnpm se usa solo durante la construcción y no queda en la imagen final.

El estado y `monitors.json` se guardan en el volumen `monitor-data` (`/app/data` dentro del contenedor), así que sobreviven a las actualizaciones. En Docker, `DATA_DIR` lo fija `docker-compose.yml` (no lo definas en `.env`) y `MONITORS_FILE`, si lo usas, debe ser una ruta relativa. Para usar un `monitors.json` propio, cópialo al volumen escribiéndolo como el usuario del contenedor (con `docker compose cp` quedaría como root y, con permisos 600, el bot no podría leerlo):

```bash
docker compose run --rm -T --no-deps monitor-bot sh -c 'cat > /app/data/monitors.json' < monitors.json
docker compose restart
```

Para actualizar (código o parches de seguridad de la imagen base), `git pull` y `docker compose up -d --build`: el compose descarga siempre la última `node:26-trixie-slim`. Los logs del contenedor rotan solos (3 ficheros de 10 MB).

**Migrar desde PM2** sin perder el estado (y sin alertas repetidas). Nunca tengas las dos instancias en marcha con el mismo `BOT_TOKEN`: Telegram responde 409 y cada alerta llegaría dos veces.

```bash
pm2 delete monitor-bot && pm2 save
docker compose up --no-start --build
docker compose run --rm -T --no-deps monitor-bot sh -c 'cat > /app/data/monitor_db.json' < monitor_db.json
docker compose run --rm -T --no-deps monitor-bot sh -c 'cat > /app/data/monitors.json' < monitors.json   # si lo tienes
docker compose up -d
```

Si prefieres una carpeta del servidor en lugar del volumen, cambia `monitor-data:/app/data` por `./data:/app/data` y da permisos al usuario del contenedor (UID 1000): `mkdir data && sudo chown 1000:1000 data`.

## 🕹️ Comandos del Bot

* `/status` - Lanza una comprobación inmediata de todas las URLs y muestra el resultado (código, tiempo de respuesta o motivo del fallo, tiempo que le queda al certificado —en horas si es menos de un día— y el error si no se pudo leer). Si detecta cambios, se envían las alertas normales.
* `/list` - Muestra los monitores numerados, con sus opciones.
* `/add https://ejemplo.com [nombre]` - Añade una URL y lanza al momento una comprobación de todas las URLs.
* `/remove 3` o `/remove https://ejemplo.com` - Quita un monitor (por su número en el último `/list` que has visto o por su URL). Si tenía alertas sin entregar, se descartan y te lo dice.
* `/help` o `/start` - Ayuda.

`/add` y `/remove` guardan los cambios en `monitors.json`. Si hasta entonces usabas `URLS`, la primera vez se crea `monitors.json` con todas tus URLs y, a partir de ahí, `URLS` se ignora. Las opciones avanzadas (`expectStatus`, `keyword`, etc.) se editan a mano en `monitors.json` y se aplican al reiniciar. Si editas el fichero con el bot en marcha, `/add` y `/remove` se niegan a escribir hasta que reinicies, para no borrar tus cambios.

Al arrancar, el bot envía un mensaje «Monitor iniciado». Si una URL ya está caída en la primera comprobación, también se avisa.

## 📨 Notificaciones locales

Con `NOTIFY_PORT` y `NOTIFY_TOKEN` definidos, el bot acepta avisos de otros servicios de la misma máquina y los reenvía en privado a los administradores (`ADMIN_IDS`), nunca a `ALERT_CHAT_IDS`. Escucha siempre en `127.0.0.1` y no se puede cambiar.

```bash
openssl rand -hex 32   # para generar NOTIFY_TOKEN
curl -X POST http://127.0.0.1:8787/notify \
  -H "Authorization: Bearer $NOTIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"Copia de seguridad terminada"}'
```

`text` es texto plano (el HTML se escapa) de hasta 500 caracteres y el cuerpo no puede pasar de 4096 bytes. Los errores se devuelven como `{"error":"..."}`:

| Código | Significado |
| --- | --- |
| `202` | Aceptado y en cola. No garantiza la entrega. |
| `400` | JSON no válido, o `text` ausente, vacío o demasiado largo. |
| `401` | Token ausente o incorrecto. |
| `404` / `405` | Ruta distinta de `/notify` / método distinto de `POST`. |
| `413` / `415` | Cuerpo demasiado grande / `Content-Type` distinto de `application/json`. |
| `429` | Cola llena (32 avisos): reintenta más tarde. |
| `503` | El bot se está cerrando. |

La cola está en memoria: si Telegram falla, cada aviso se reintenta un par de veces y después se descarta con un error en el log. Al cerrar, el bot espera unos segundos a entregar los pendientes. Si el puerto está ocupado, lo indica en el log y sigue monitorizando sin el receptor.

En Docker, `127.0.0.1` es el del propio contenedor, así que el receptor no es accesible desde el servidor ni publicando el puerto. En Linux puedes usar `network_mode: host`.

## 📂 Estructura

* `index.js`: punto de entrada (arranque, ciclo periódico y apagado limpio).
* `src/config.js`: lectura y validación de la configuración.
* `src/targets.js`: `monitors.json` (validación, lectura, escritura) y altas/bajas de `/add` y `/remove`.
* `src/checker.js`: comprobación HTTP de una URL.
* `src/tlscheck.js`: lectura de la caducidad del certificado TLS.
* `src/monitor.js`: lógica de estados, umbral de fallos, avisos de certificado y alertas pendientes.
* `src/state.js` y `src/fsutil.js`: persistencia en `monitor_db.json`.
* `src/bot.js`: comandos de Telegram y reconexión.
* `src/notifyServer.js`: receptor HTTP de notificaciones locales.
* `src/format.js`: textos de alertas e informes.
* `test/`: tests (`pnpm test`).
* `monitor_db.json`: estado persistente (autogenerado). Si lo borras, el bot vuelve a empezar desde cero: no avisará de las URLs que estén online y sí de las que estén caídas.
* `ecosystem.config.js`: configuración de PM2.
* `Dockerfile` y `docker-compose.yml`: despliegue con Docker.
