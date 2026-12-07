# The build stage runs on the builder's own platform: its output (static web build, bundled
# server engine) is platform-independent, so `--platform linux/amd64` needs no emulation.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ENV VITE_SELFHOST=1
RUN npm run build && npm exec -- tsc -p selfhost/tsconfig.json && npm exec -- vite build --config selfhost/vite.config.mjs && mkdir -p /out/data

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-engine ./dist-engine
COPY package.json ./
COPY selfhost/server.mjs selfhost/worker.mjs selfhost/hash-password.mjs selfhost/island.png selfhost/login.html selfhost/maps.html selfhost/maps.js ./selfhost/
COPY --from=build --chown=node:node /out/data /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/login').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "selfhost/server.mjs"]
