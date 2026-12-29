# Image for the Tenentis OS CLIs and the reference API
# (docker compose --profile app). Node runs the TypeScript sources directly
# (type stripping); only the runtime dependencies are installed.
# Not a hardened production image.
FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Optional extra CA bundle for TLS-intercepting corporate proxies:
# set TENENTIS_EXTRA_CA_FILE in .env (passed as a BuildKit secret, never stored in the image).
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --prod

COPY tsconfig.json ./
COPY src ./src
COPY db ./db

USER node
# Production is the default: without OIDC and verified database TLS the server
# refuses to start. docker-compose.yml selects development explicitly.
ENV NODE_ENV=production
CMD ["node", "src/cli/serve.ts"]
