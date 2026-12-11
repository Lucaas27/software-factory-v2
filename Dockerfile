FROM node:24.14.1-bookworm-slim AS dependencies

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    npm_config_audit=false \
    npm_config_userconfig=/nonexistent/user-config \
    npm_config_globalconfig=/nonexistent/global-config

COPY package.json package-lock.json ./
COPY scripts/install-dependencies.mjs ./scripts/install-dependencies.mjs
RUN --mount=type=secret,id=factory_npm_token \
    node scripts/install-dependencies.mjs

FROM dependencies AS worker-base
ENV NODE_ENV=production
COPY --chown=node:node src ./src
COPY --chown=node:node playbook ./playbook
COPY --chown=node:node scripts/worker.mjs ./scripts/worker.mjs
USER node
CMD ["node", "scripts/worker.mjs", "run", "--config", "/worker/config/config.json"]

FROM dependencies AS build
COPY next.config.mjs postcss.config.mjs tsconfig.json next-env.d.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM node:24.14.1-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    npm_config_audit=false \
    npm_config_userconfig=/nonexistent/user-config \
    npm_config_globalconfig=/nonexistent/global-config \
    FACTORY_DATABASE_PATH=/data/factory.sqlite

COPY --from=build --chown=node:node /app/package.json /app/next.config.mjs ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.next ./.next
COPY --chown=node:node playbook ./playbook
COPY --from=build --chown=node:node /app/scripts/next.mjs ./scripts/next.mjs
COPY --from=build --chown=node:node /app/scripts/backup.mjs ./scripts/backup.mjs
COPY --from=build --chown=node:node /app/src/auth/config.ts ./src/auth/config.ts
COPY --from=build --chown=node:node /app/src/server/auth/config.ts ./src/server/auth/config.ts
RUN mkdir /data && chown node:node /data

USER node
EXPOSE 3000
CMD ["sh", "-c", "node --input-type=module -e 'import { readServerAuthConfig } from \"./src/server/auth/config.ts\"; try { readServerAuthConfig(process.env); } catch { console.error(\"Invalid authentication server configuration\"); process.exit(1); }' && exec node scripts/next.mjs start --hostname 0.0.0.0"]
