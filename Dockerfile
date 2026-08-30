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

FROM base AS web
CMD ["npm", "run", "web", "--", "--host", "0.0.0.0"]
