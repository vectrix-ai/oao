# syntax=docker/dockerfile:1

# The archive targets the Linux x86-64 guest, independent of the worker host.
ARG SANDBOX_PLATFORM=linux/amd64
FROM --platform=$SANDBOX_PLATFORM debian:bookworm-slim AS toolchain-build
COPY infra/sandbox-tools/install.sh /build/install.sh
RUN sh /build/install.sh
COPY infra/sandbox-tools/package.sh infra/sandbox-tools/launch.sh /build/
RUN sh /build/package.sh

FROM --platform=$SANDBOX_PLATFORM debian:bookworm-slim AS toolchain-test
COPY --from=toolchain-build /out/ /out/
COPY infra/sandbox-tools/verify.sh /verify.sh
USER nobody
RUN --network=none sh /verify.sh

FROM scratch AS sandbox-tools
COPY --from=toolchain-test /out/ /

FROM node:22.22.2-bookworm-slim AS build

# Keep the promoted image provider-neutral. The API receives AUTH_PROVIDER at
# runtime; the console discovers the configured provider from API behavior.
ARG AUTH_PROVIDER
ARG VITE_OAO_API_MODE=http
ENV PNPM_HOME=/pnpm
ENV PATH="${PNPM_HOME}:${PATH}"
ENV AUTH_PROVIDER=${AUTH_PROVIDER}
ENV VITE_OAO_API_MODE=${VITE_OAO_API_MODE}

WORKDIR /app

RUN corepack enable && corepack install --global pnpm@10.27.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json .npmrc ./
COPY patches/ patches/
RUN pnpm fetch --frozen-lockfile

COPY . .
RUN pnpm install --offline --frozen-lockfile \
 && pnpm build \
 && pnpm --filter @oao/api --prod deploy --legacy /opt/oao-api \
 && pnpm --filter @oao/runtime-worker --prod deploy --legacy /opt/oao-runtime-worker

FROM node:22.22.2-bookworm-slim AS runtime

ARG OAO_RELEASE
ENV OAO_RELEASE=${OAO_RELEASE}
ENV NODE_ENV=production
COPY --from=sandbox-tools / /opt/oao-sandbox-tools/
ENV OAO_SANDBOX_TOOLS=/opt/oao-sandbox-tools/tools.tar.gz

WORKDIR /app

COPY --from=build --chown=node:node /opt/oao-api /app/apps/api
COPY --from=build --chown=node:node /opt/oao-runtime-worker /app/apps/runtime-worker
COPY --from=build --chown=node:node /app/apps/console/dist /app/apps/console/dist
COPY --from=build --chown=node:node /app/docker-entrypoint.sh /app/docker-entrypoint.sh

RUN chmod 0555 /app/docker-entrypoint.sh

USER node

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["api"]
