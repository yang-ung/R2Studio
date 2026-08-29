FROM node:25-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

FROM base AS api
CMD ["sh", "-c", "npm run db:migrate && npm run api"]

FROM base AS worker
RUN npm install -g @openai/codex@0.150.1
CMD ["sh", "-c", "npm run db:migrate && npm run worker"]

FROM base AS web
CMD ["npm", "run", "web", "--", "--host", "0.0.0.0"]
