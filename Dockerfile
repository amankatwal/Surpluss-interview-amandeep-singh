FROM node:22-bookworm-slim AS build

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /workspace

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
  && corepack prepare pnpm@12.4.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/database/package.json packages/database/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" \
  DIRECT_URL="postgresql://build:build@127.0.0.1:5432/build" \
  pnpm --filter @rwp/database prisma:generate

RUN pnpm -r --if-present build

FROM build AS migrate
ENV NODE_ENV=production
CMD ["pnpm", "--filter", "@rwp/database", "exec", "prisma", "migrate", "deploy"]

FROM build AS api
ENV NODE_ENV=production
ENV API_PORT=3001
EXPOSE 3001
CMD ["node", "apps/api/dist/main.js"]

FROM build AS worker
ENV NODE_ENV=production
CMD ["node", "apps/worker/dist/main.js"]

FROM build AS web
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
EXPOSE 3000
CMD ["pnpm", "--filter", "@rwp/web", "start"]