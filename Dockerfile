FROM node:25-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

FROM base AS api
CMD ["sh", "-c", "npm run db:migrate && exec npm run api"]

FROM base AS worker
# Worker는 source workspace를 mount하거나 local Codex/verifier를 실행하지 않는다.
# logical workspace reference와 runner evidence 계약만 처리한다.
CMD ["sh", "-c", "npm run db:migrate && exec npm run worker"]

FROM node:25-alpine AS runner-base
WORKDIR /app
COPY package.json package-lock.json ./
# runner image를 만드는 control-plane build에서도 repository lifecycle script를 실행하지
# 않는다. 실제 운영에서는 이 build context 자체를 untrusted workspace와 분리한 reviewed
# artifact로 공급해야 한다.
RUN npm ci --ignore-scripts
COPY src ./src

FROM runner-base AS runner
# Docker socket을 쓰는 supervisor는 TCB라 root socket access가 필요하다. hostile
# workspace는 이 image가 아니라 별도 non-root runner-job container에서만 실행한다.
RUN sha256sum package-lock.json | cut -d ' ' -f1 > /app/.runner-package-lock.sha256 \
  && chmod 0444 /app/.runner-package-lock.sha256
CMD ["/usr/local/bin/node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "/app/src/runner/index.ts"]

FROM runner-base AS runner-stage
# Stager만 원본 workspace mount를 읽고 verifier runner에는 정제한 named volume만 준다.
CMD ["/usr/local/bin/node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "/app/src/runner/stage-workspaces.ts"]

FROM node:25-alpine AS runner-job
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts \
  && addgroup -S -g 10002 r2job \
  && adduser -S -D -H -u 10002 -G r2job r2job
COPY src/runner/control-plane-verifier-profile.ts ./src/runner/control-plane-verifier-profile.ts
COPY src/runner/control-plane-verifier-suite.ts ./src/runner/control-plane-verifier-suite.ts
COPY src/runner/control-plane-vite-config.mjs ./src/runner/control-plane-vite-config.mjs
COPY src/runner/verifier-harness.ts ./src/runner/verifier-harness.ts
COPY src/runner/verifier-scratch.ts ./src/runner/verifier-scratch.ts
COPY src/runner/verifier-watchdog.sh ./src/runner/verifier-watchdog.sh
COPY src/shared/verifier-registry.ts ./src/shared/verifier-registry.ts
COPY src/worker/verifiers.ts ./src/worker/verifiers.ts
RUN chmod 0555 /app/src/runner/verifier-watchdog.sh
USER 10002:10002
CMD ["/usr/local/bin/node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "/app/src/runner/verifier-harness.ts", "typecheck"]

FROM base AS web
CMD ["npm", "run", "web", "--", "--host", "0.0.0.0"]
