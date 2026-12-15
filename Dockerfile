# AI Company HQ — production image (Alpine, non-root).
FROM node:24-alpine AS base
RUN echo "os-refresh 2026-12-15" && apk upgrade --no-cache

FROM base AS deps
WORKDIR /app
COPY hq/package.json hq/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM base
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000
COPY --from=deps /app/node_modules ./node_modules
COPY hq/src ./src
COPY hq/public ./public
RUN chown -R node:node /app
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
