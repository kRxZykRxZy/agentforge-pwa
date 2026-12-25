FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/tmp/agentforge/agentforge.sqlite

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates python3 python3-pip build-essential tini \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --break-system-packages --no-cache-dir ddgs

WORKDIR /app
COPY . .

COPY mobile.css /tmp/mobile.css

RUN npm install --include=dev react-markdown remark-gfm \
    && node --check server/daytona.js \
    && node --check server/daytona-auth.js \
    && node --check server/freeinference-queue.js \
    && node --check server/tools.js \
    && node --check server/agent.js \
    && node --check server/index.js \
    && npm run typecheck \
    && npm run build \
    && find /app -type d -name dist -exec sh -c 'mkdir -p "$1/assets"; cp /tmp/mobile.css "$1/assets/mobile.css"; if [ -f "$1/index.html" ]; then sed -i "s#</head>#<link rel=\\"stylesheet\\" href=\\"/assets/mobile.css\\"></head>#" "$1/index.html"; fi' _ {} + \
    && npm prune --omit=dev \
    && mkdir -p /tmp/agentforge \
    && chmod 0777 /tmp/agentforge

EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
