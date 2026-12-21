FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev

COPY config ./config
COPY public ./public
COPY scripts ./scripts
COPY src ./src
COPY hooks ./hooks
COPY .env.example ./

RUN mkdir -p /app/data/plugins /app/data/users /app/var /app/archive

ENV NODE_NO_WARNINGS=1 \
    HOST=0.0.0.0 \
    PORT=3210 \
    DATA_DIR=/app/data \
    VAR_DIR=/app/var \
    ARCHIVE_DIR=/app/archive

EXPOSE 3210

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3210) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
