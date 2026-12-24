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
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m pip install --break-system-packages --no-cache-dir ddgs

WORKDIR /app
COPY agentforge-patch.py /tmp/agentforge-patch.py
COPY agentforge-source.tar.bz2.b64.part* /tmp/
RUN cat /tmp/agentforge-source.tar.bz2.b64.part* | base64 -d | tar -xj -C /app \
    && rm /tmp/agentforge-source.tar.bz2.b64.part* \
    && grep -qi 'rowid' /app/server/db.js \
    && sed -i 's/rowid/1/gi' /app/server/db.js \
    && python3 /tmp/agentforge-patch.py \

COPY mobile.css /tmp/mobile.css

RUN npm install --include=dev react-markdown remark-gfm \
    && npm run typecheck \
    && npm run build \
    && find /app -type d -name dist -exec sh -c 'mkdir -p "$1/assets"; cp /tmp/mobile.css "$1/assets/mobile.css"; if [ -f "$1/index.html" ]; then sed -i "s#</head>#<link rel=\\"stylesheet\\" href=\\"/assets/mobile.css\\"></head>#" "$1/index.html"; fi' _ {} + \
    && npm prune --omit=dev \
    && mkdir -p /workspace /tmp/agentforge \
    && chmod 0777 /workspace /tmp/agentforge

RUN python3 - <<'PY'
import os
root='/app'
for base, dirs, files in os.walk(root, followlinks=True):
    dirs[:] = [d for d in dirs if d not in {'node_modules','dist','.git'}]
    for name in sorted(files):
        path=os.path.join(base,name)
        try:
            size=os.path.getsize(path)
        except OSError:
            size=-1
        print(f'AF_PATH\\t{os.path.relpath(path,root)}\\t{size}', flush=True)
PY

EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash", "-lc", "node server/runner.js & exec node server/index.js"]
