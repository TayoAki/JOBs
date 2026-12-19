# syntax=docker/dockerfile:1
# Vane (https://github.com/ItzCrazyKns/Vane, MIT licence) built from a pinned upstream commit,
# with the Relay model provider added. Follows upstream's Dockerfile.slim (SearxNG runs separately).
ARG VANE_REF=81b04e803e4b286f5be6b4a937d4d5904542b298

FROM node:24.5.0-slim AS builder
ARG VANE_REF
COPY with-ca.sh /usr/local/bin/with-ca
RUN --mount=type=secret,id=ca_cert,required=false \
    with-ca sh -c 'apt-get update && apt-get install -y python3 python3-pip sqlite3 && rm -rf /var/lib/apt/lists/*'

WORKDIR /home/vane
ADD https://github.com/ItzCrazyKns/Vane.git#${VANE_REF} ./
COPY relay-provider /tmp/relay/relay-provider
COPY apply-relay-provider.mjs /tmp/relay/
RUN node /tmp/relay/apply-relay-provider.mjs /home/vane

RUN --mount=type=secret,id=ca_cert,required=false \
    with-ca yarn install --frozen-lockfile --network-timeout 600000
RUN mkdir -p /home/vane/data && NEXT_TELEMETRY_DISABLED=1 yarn build

FROM node:24.5.0-slim
COPY with-ca.sh /usr/local/bin/with-ca
RUN --mount=type=secret,id=ca_cert,required=false \
    with-ca sh -c 'apt-get update && apt-get install -y python3 python3-pip sqlite3 && rm -rf /var/lib/apt/lists/*'

WORKDIR /home/vane
COPY --from=builder /home/vane/public ./public
COPY --from=builder /home/vane/.next/static ./public/_next/static
COPY --from=builder /home/vane/.next/standalone ./
COPY --from=builder /home/vane/data ./data
COPY --from=builder /home/vane/drizzle ./drizzle
COPY --from=builder /home/vane/LICENSE ./LICENSE
RUN mkdir /home/vane/uploads

# The standalone build already contains Playwright (Vane's scraper uses it), so install only its headless
# Chromium and system libraries, using the installer of the same Playwright version. Upstream's
# `yarn add playwright` reinstalls every dependency instead (~7 GB).
RUN --mount=type=secret,id=ca_cert,required=false \
    with-ca sh -c 'v=$(node -p "require(\"./node_modules/playwright/package.json\").version") \
      && cd /tmp && npx -y "playwright@$v" install --with-deps --only-shell chromium \
      && npm cache clean --force && rm -rf /var/lib/apt/lists/*'

ENV NEXT_TELEMETRY_DISABLED=1
EXPOSE 3000
CMD ["node", "server.js"]
