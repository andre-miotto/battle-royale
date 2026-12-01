# Servidor do jogo — build em 2 estágios (compila TS -> JS; runtime só com deps de produção).
# Pensado para o plano free do Render (0,1 CPU / 512 MB): sem tsx em produção.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --workspace=shared --workspace=server --include-workspace-root
COPY shared shared
COPY server server
RUN npm run build -w server

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --omit=dev --workspace=shared --workspace=server --include-workspace-root
COPY --from=build /app/server/dist server/dist
# O Render injeta PORT em runtime; este é só o padrão.
ENV PORT=10000
EXPOSE 10000
CMD ["node", "server/dist/server.mjs"]
