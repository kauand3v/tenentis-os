# Development image for the Tenentis OS CLIs and the reference API
# (docker compose --profile app). Node runs the TypeScript sources directly
# (type stripping); only the runtime dependency `pg` is installed.
# Not a hardened production image.
FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY tsconfig.json ./
COPY src ./src
COPY db ./db

USER node
ENV NODE_ENV=development
CMD ["node", "src/cli/serve.ts"]
