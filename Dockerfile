ARG R2STUDIO_BUILD_REVISION=development-unverified

FROM node:25-alpine AS base
WORKDIR /app
ARG R2STUDIO_BUILD_REVISION
LABEL org.opencontainers.image.revision=$R2STUDIO_BUILD_REVISION
ENV R2STUDIO_BUILD_REVISION=$R2STUDIO_BUILD_REVISION
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

FROM base AS api
CMD ["npm", "run", "api"]

FROM base AS worker
# Worker는 source workspace를 mount하거나 local Codex/verifier를 실행하지 않는다.
# logical workspace reference와 runner evidence 계약만 처리한다.
CMD ["npm", "run", "worker"]

FROM base AS migrate
CMD ["npm", "run", "db:migrate"]

FROM base AS bootstrap
CMD ["npm", "run", "auth:bootstrap"]

FROM node:25-alpine AS runner-base
WORKDIR /app
ARG R2STUDIO_BUILD_REVISION
LABEL org.opencontainers.image.revision=$R2STUDIO_BUILD_REVISION
ENV R2STUDIO_BUILD_REVISION=$R2STUDIO_BUILD_REVISION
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
ARG R2STUDIO_BUILD_REVISION
LABEL org.opencontainers.image.revision=$R2STUDIO_BUILD_REVISION
# verifier job은 closed-set 실행 환경을 유지한다. revision은 OCI label로만 증명하고
# untrusted sandbox에 새 control-plane 환경변수를 전달하지 않는다.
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
