# syntax = docker/dockerfile:1

# From https://github.com/vercel/next.js/blob/canary/examples/with-docker/Dockerfile

FROM node:26.13.1-alpine AS base

# Keep aligned with package.json#packageManager; match the base image libc.
COPY --from=ghcr.io/pnpm/pnpm:12.21.0-alpine /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done

# Install dependencies only when needed
FROM base AS builder
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat
WORKDIR /app
ENV CI=true

# Install dependencies
COPY --link package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --link patches patches
COPY --link apps/cms/package.json apps/cms/
COPY --link libs/shared/package.json libs/shared/
COPY --link libs/payload-types/package.json libs/payload-types/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @fxmk/cms install --frozen-lockfile --store-dir=/pnpm/store

# Copy application code
COPY --link apps/cms apps/cms
COPY --link libs/shared libs/shared
COPY --link libs/payload-types/src/media.ts libs/payload-types/src/media.ts

# Next.js collects completely anonymous telemetry data about general usage.
# Learn more here: https://nextjs.org/telemetry
# Uncomment the following line in case you want to disable telemetry during the build.
# ENV NEXT_TELEMETRY_DISABLED 1

RUN cp apps/cms/package.json /tmp/cms-package.json
ARG APP_VERSION=0.0.0-unknown
RUN node -e "const fs=require('node:fs'); const file='apps/cms/package.json'; const pkg=JSON.parse(fs.readFileSync(file,'utf8')); pkg.version=process.env.APP_VERSION; fs.writeFileSync(file, JSON.stringify(pkg, null, 2)+'\n');"

RUN cd apps/cms && \
    NODE_OPTIONS=--no-deprecation ./node_modules/.bin/payload generate:types && \
    NODE_OPTIONS=--no-deprecation ./node_modules/.bin/next build
RUN node -e "const fs=require('node:fs'); const file='apps/cms/.next/standalone/apps/cms/package.json'; const pkg=JSON.parse(fs.readFileSync(file,'utf8')); pkg.version=process.env.APP_VERSION; fs.writeFileSync(file, JSON.stringify(pkg, null, 2)+'\n');"
RUN cp /tmp/cms-package.json apps/cms/package.json

# Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
# Uncomment the following line in case you want to disable telemetry during runtime.
# ENV NEXT_TELEMETRY_DISABLED 1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy source files so that we can run scripts like 'payload migrate'
COPY --from=builder /app .

RUN mv apps/cms/.next/static apps/cms/.next/standalone/apps/cms/.next/static
RUN cp apps/cms/public apps/cms/.next/standalone/apps/cms/public -r

# Set the correct permission for prerender cache
RUN chown nextjs:nodejs apps/cms/.next/standalone/apps/cms/.next

USER nextjs

EXPOSE 3001

ENV PORT=3001

# server.js is created by next build from the standalone output
# https://nextjs.org/docs/pages/api-reference/next-config-js/output
CMD HOSTNAME="0.0.0.0" node apps/cms/.next/standalone/apps/cms/server.js
