FROM node:25-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

FROM base AS api
CMD ["sh", "-c", "npm run db:migrate && exec npm run api"]

FROM base AS worker
# Worker는 Codex binary를 설치하지 않는다. workspace mount는 아직 logical path
# 검증과 workspace.file evidence용이며, 다음 단계에서 trusted runner로 옮긴다.
RUN mkdir -p /app/runtime/agents /app/runtime/projects
CMD ["sh", "-c", "npm run db:migrate && exec npm run worker"]

FROM base AS runner
# Runner는 신뢰 경계 안의 고정 verifier만 실행한다. 별도 서비스 사용자와 job root를
# 이미지 단계에서 준비해 read-only root filesystem에서도 쓰기 범위를 tmpfs로 한정한다.
RUN addgroup -S -g 10001 r2runner \
  && adduser -S -D -H -u 10001 -G r2runner r2runner \
  && mkdir -p /app/.runner-jobs \
  && sha256sum package-lock.json | cut -d ' ' -f1 > /app/.runner-package-lock.sha256 \
  && chmod 0444 /app/.runner-package-lock.sha256 \
  && chown -R r2runner:r2runner /app/.runner-jobs
USER 10001:10001
CMD ["npm", "run", "runner"]

FROM base AS runner-stage
# Stager만 원본 workspace mount를 읽고 verifier runner에는 정제한 named volume만 준다.
CMD ["npm", "run", "runner:stage"]

FROM base AS web
CMD ["npm", "run", "web", "--", "--host", "0.0.0.0"]
