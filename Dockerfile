FROM node:22-alpine

WORKDIR /app

# Dependency layer — cached unless package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci

# Source + build inputs.
COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
COPY scripts ./scripts
COPY drizzle ./drizzle

# Compile src/ -> dist/ (tsc; scripts/ run via tsx, not compiled).
RUN npm run build

# Runtime default; placed AFTER npm ci/build so devDeps remain installed.
ENV NODE_ENV=production

EXPOSE 3000

# Healthcheck uses Node's global fetch (Node 18+) — no curl/wget in alpine
# needed. /health is unauthenticated and DB-free.
HEALTHCHECK --interval=10s --timeout=3s --retries=5 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
