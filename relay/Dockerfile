# syntax=docker/dockerfile:1
FROM oven/bun:1.4-alpine
WORKDIR /app

COPY package.json bun.lock ./
# The optional "ca_cert" build secret lets the install trust a TLS-inspecting proxy's CA.
RUN --mount=type=secret,id=ca_cert,required=false \
    sh -c 'if [ -f /run/secrets/ca_cert ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca_cert; fi; bun install --frozen-lockfile'

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY migrations ./migrations
COPY seed ./seed
RUN bun run build:web

ENV PORT=8080
EXPOSE 8080
USER bun
HEALTHCHECK --interval=10s --timeout=3s --retries=12 CMD wget -qO- http://localhost:8080/app/api/config >/dev/null || exit 1
CMD ["bun", "src/servers/all.ts"]
