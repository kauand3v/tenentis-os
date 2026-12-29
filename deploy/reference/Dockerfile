# EXPERIMENTAL reference image for the API, the job worker and the operator
# commands. See docs/v020/DEPLOYMENT.md. Build from the repository root:
#
#   docker build -f deploy/reference/Dockerfile -t tenentis-os:local .
#
# The base image is pinned by digest. Renew it on purpose, and scan the result.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# --frozen-lockfile checks every package against the hash in the lockfile.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
# Package managers are not needed at run time and would help an intruder.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn* /opt/yarn* /sbin/apk /etc/apk /lib/apk /usr/lib/apk
WORKDIR /app
# Owned by root, so the process cannot change its own code.
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY db ./db
USER node
# Without a complete production configuration the server refuses to start.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
EXPOSE 3000
# Node.js is process 1 and handles SIGTERM itself (src/http/lifecycle.ts).
CMD ["node", "src/cli/serve.ts"]
