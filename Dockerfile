# Study Material Coach — production image.
# Build:  docker build -t study-coach .
# Run:    docker run --rm -p 3000:3000 --env-file .env -v "$(pwd)/data:/app/data" study-coach
# (docker compose up does the same; see docker-compose.yml)

FROM node:22-slim

WORKDIR /app

# Install dependencies first so this layer is cached across code changes.
# bcrypt and better-sqlite3 ship prebuilt binaries for linux x64 glibc.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# data/ is created automatically by src/config/db.js; mount a volume here to
# keep the SQLite database across container restarts.
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
