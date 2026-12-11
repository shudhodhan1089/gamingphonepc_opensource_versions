FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/host/package.json apps/host/package.json
COPY apps/controller/package.json apps/controller/package.json
COPY apps/relay/package.json apps/relay/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/game-core/package.json packages/game-core/package.json
COPY packages/games/pocket-lanes/package.json packages/games/pocket-lanes/package.json

RUN npm ci

COPY apps apps
COPY packages packages

RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV TRUST_PROXY=1

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/relay/package.json ./apps/relay/package.json
COPY --from=builder /app/apps/relay/dist ./apps/relay/dist
COPY --from=builder /app/apps/host/dist ./apps/host/dist
COPY --from=builder /app/apps/controller/dist ./apps/controller/dist

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "apps/relay/dist/index.js"]
