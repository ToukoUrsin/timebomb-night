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

# The crew runs as root and alone holds GITHUB_TOKEN, SONAR_TOKEN and RELAY_KEY. Other people's code runs as
# "runner" (installs, test suites) and Tirion as "night": neither can read root's /proc/<pid>/environ.
# Both share the group "work", which owns the work folders (scripts/start.sh).
RUN groupadd work \
 && useradd --create-home --shell /bin/bash --gid work runner \
 && useradd --create-home --shell /bin/bash --gid work night \
 && git config --system safe.directory '*'

# Tirion, its home and its settings belong to "night".
USER night
RUN HOME=/home/night curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | HOME=/home/night sh -s -- --no-app --no-shell-update
USER root
ENV PATH=/home/night/.local/bin:/home/night/.tirion/bin:$PATH

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npm install -g @sonar/scan \
 && ln -sf "$(npm root -g)/@sonar/scan/bin/sonar-scanner.js" /usr/local/bin/sonar-scanner \
 && chmod +x /usr/local/bin/sonar-scanner
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY fleet.json fleet-dry.json ./

ENV NODE_ENV=production DATA_DIR=/data PORT=8080 \
    SONAR_USER_HOME=/data/cache/sonar npm_config_cache=/data/cache/npm PIP_CACHE_DIR=/data/cache/pip UV_CACHE_DIR=/data/cache/uv
EXPOSE 8080
CMD ["sh", "/app/scripts/start.sh"]
