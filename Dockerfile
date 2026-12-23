FROM node:22.22.1-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.client.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY client/ ./client/
RUN npm run build

FROM node:22.22.1-bookworm-slim
WORKDIR /app
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/
COPY --chown=node:node public/ ./public/
COPY --from=build --chown=node:node /app/public/app.js /app/public/account.js ./public/
ENV NODE_ENV=production DATA_DIR=/data LISTEN_HOST=0.0.0.0 PORT=8787
USER node
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
