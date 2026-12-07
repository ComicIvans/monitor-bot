# Debian (glibc) en vez de Alpine: Node 26 solo da soporte a musl con kernel >= 6.12 en el
# host, y la variante glibc funciona en cualquier servidor (kernel >= 4.18) y en ARM.

# --- Dependencias de producción ---
FROM node:26-trixie-slim AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
# Node 25+ ya no trae Corepack: se instala pnpm en la versión exacta de "packageManager".
# Esta etapa (pnpm, su almacén y la caché de npm) no llega a la imagen final.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")" \
 && pnpm install --prod --frozen-lockfile --store-dir=/tmp/pnpm-store

# --- Imagen final ---
FROM node:26-trixie-slim
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/app/data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json index.js ./
COPY src ./src

# Estado (monitor_db.json) y monitors.json viven en un volumen, propiedad del usuario sin privilegios.
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME /app/data

CMD ["node", "index.js"]
