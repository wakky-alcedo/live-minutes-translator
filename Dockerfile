FROM node:22.23.0-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY server server
COPY public public
COPY config config
USER node
ENV NODE_ENV=production
CMD ["node", "--disable-warning=ExperimentalWarning", "server/main.mjs"]
