# syntax=docker/dockerfile:1

# Two stages: compile with every dependency, then ship only what runs.
# Build from this folder:  docker build -t tomato-live-app .
ARG NODE_VERSION=24

# ---------------------------------------------------------------- build
FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app

# Prisma's schema engine needs OpenSSL, which the slim image leaves out.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# `npm ci` runs the postinstall script (`prisma generate`), so the schema and the
# Prisma config must be in place before it. Copying them ahead of the source keeps
# this layer cached until the dependencies or the schema change.
COPY package.json package-lock.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN --mount=type=cache,target=/root/.npm npm ci

COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

# Drop the development dependencies. `prisma` is a regular dependency on purpose:
# the container applies migrations itself when it starts.
RUN npm prune --omit=dev

# ---------------------------------------------------------------- runtime
FROM node:${NODE_VERSION}-slim AS runtime
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    # Keep the Prisma CLI quiet and offline apart from the database.
    CHECKPOINT_DISABLE=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/prisma.config.ts ./
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --chown=node:node --chmod=755 docker-entrypoint.sh ./

USER node
EXPOSE 3000

# Liveness only (GET /health touches no dependency). A database outage must not
# make Docker call a healthy process broken. The start period covers migrations.
HEALTHCHECK --interval=15s --timeout=3s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["./docker-entrypoint.sh"]
