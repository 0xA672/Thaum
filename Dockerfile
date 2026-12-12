FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY README.md LICENSE ./

ENV SYMBOLIC_HOST=0.0.0.0
ENV SYMBOLIC_PORT=8787

EXPOSE 8787

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "src/cli.js", "serve"]
