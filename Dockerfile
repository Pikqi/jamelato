ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app
# no packageManager pin — corepack's bundled pnpm; don't prompt for its download
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:${NODE_VERSION}-alpine
WORKDIR /app
ARG PORT=3001
ENV PORT=$PORT
COPY package.json ./
COPY src/server/ src/server/
COPY --from=build /app/dist dist/
EXPOSE $PORT
CMD ["node", "--experimental-strip-types", "src/server/signaling.ts"]
