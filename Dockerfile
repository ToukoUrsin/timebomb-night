FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg faketime python3 python3-venv python3-pip \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash night \
 && install -d -o night -g night /app /data

USER night
ENV HOME=/home/night
RUN curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh -s -- --no-app --no-shell-update
ENV PATH=/home/night/.local/bin:/home/night/.tirion/bin:$PATH

WORKDIR /app
COPY --chown=night:night package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=night:night src ./src
COPY --chown=night:night web ./web
COPY --chown=night:night scripts ./scripts
COPY --chown=night:night fleet.json fleet-dry.json ./

ENV NODE_ENV=production DATA_DIR=/data PORT=8080 \
    npm_config_cache=/data/cache/npm PIP_CACHE_DIR=/data/cache/pip UV_CACHE_DIR=/data/cache/uv
EXPOSE 8080
CMD ["sh", "/app/scripts/start.sh"]
