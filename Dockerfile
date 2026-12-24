FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    RUNNER_PORT=3020 \
    RUNNER_BIND=127.0.0.1 \
    AGENT_WORKSPACE=/workspace \
    DATABASE_PATH=/tmp/agentforge/agentforge.sqlite

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git git-lfs openssh-client python3 python3-pip \
      build-essential procps tini jq findutils grep sed coreutils tar gzip bzip2 \
    && git lfs install --system \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY agentforge-source.tar.bz2.b64.part* /tmp/
RUN cat /tmp/agentforge-source.tar.bz2.b64.part* | base64 -d | tar -xj -C /app \
    && rm /tmp/agentforge-source.tar.bz2.b64.part* \
    && grep -qi 'rowid' /app/server/db.js \
    && sed -i 's/rowid/1/gi' /app/server/db.js
RUN echo '=== APP STATE / EFFECTS ===' && sed -n '85,245p' /app/src/App.tsx && echo '=== APP SEND / CONVERSATION HANDLERS ===' && sed -n '300,415p' /app/src/App.tsx && echo '=== MESSAGE COMPONENTS ===' && grep -RInE 'function MessageBubble|const MessageBubble|function Tool|tool_calls|tool_call' /app/src --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' | head -100 && echo '=== SOURCE FILES ===' && find /app/src -maxdepth 2 -type f | sort
COPY mobile.css /tmp/mobile.css

RUN npm install --include=dev \
    && npm run build \
    && find /app -type d -name dist -exec sh -c 'mkdir -p "$1/assets"; cp /tmp/mobile.css "$1/assets/mobile.css"; if [ -f "$1/index.html" ]; then sed -i "s#</head>#<link rel=\\"stylesheet\\" href=\\"/assets/mobile.css\\"></head>#" "$1/index.html"; fi' _ {} + \
    && npm prune --omit=dev \
    && mkdir -p /workspace /tmp/agentforge \
    && chmod 0777 /workspace /tmp/agentforge

EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash", "-lc", "node server/runner.js & exec node server/index.js"]
