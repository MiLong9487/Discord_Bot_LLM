# Multi-stage build supporting both linux/arm64 and linux/amd64
FROM node:24-slim AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim AS runner

# Create dedicated low-privilege user
RUN groupadd --system botuser && useradd --system --gid botuser --create-home botuser

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY config.example ./config
COPY config.example.json ./.env.example ./

RUN mkdir -p /app/data /app/runtime/sandbox-cwd /app/logs && \
    chown -R botuser:botuser /app/data /app/runtime /app/logs && \
    chmod 700 /app/runtime/sandbox-cwd

USER botuser

CMD ["node", "dist/index.js"]
