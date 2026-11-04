FROM ghcr.io/jeffreybergier/altivec-intelligence:latest

# Server, controller, Pi's native tools, and Altivec share this container.
# No Docker daemon/socket or Docker CLI is needed for agent execution.
RUN apt-get update && apt-get install -y --no-install-recommends python3-jsonschema \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund \
    && npx playwright-core install --with-deps chromium
COPY source ./source
COPY schemas ./schemas
COPY config ./config
COPY tests ./tests
COPY scripts ./scripts
COPY *.py tsconfig.json ./
# The source bind mount is read-only; dependencies are supplied by a separate
# Docker-managed volume populated from this image's /app/node_modules.
ENTRYPOINT []
# SDK archives are verified/extracted only at runtime, never in image layers.
CMD ["bash", "scripts/start-app.sh"]
