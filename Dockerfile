# syntax=docker/dockerfile:1

FROM oven/bun:1.5-alpine AS build

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile

COPY server.ts sync.ts logger.ts sanitize.ts types.ts ./
RUN bun x tsc --noEmit

RUN bun compile --production ./server.ts --outfile /app/server


FROM alpine:3.21 AS deploy

ENV NODE_ENV=production
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

RUN apk add --no-cache ca-certificates libstdc++ \
    && addgroup -S app && adduser -S app -G app

WORKDIR /app

COPY --from=build /app/server ./server

RUN mkdir -p /snapshots /logs && chown -R app:app /snapshots /logs

USER app

EXPOSE 8080

CMD ["./server"]
