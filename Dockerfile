FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --omit=dev --workspace=packages/server --no-audit --no-fund
COPY --from=build /app/packages/server/dist packages/server/dist
COPY --from=build /app/packages/web/dist packages/web/dist
# Inside the container we bind to 0.0.0.0 but publish only to the HOST loopback
# in docker-compose.yml — the local-first guarantee is enforced at the port mapping.
ENV PULSEDBA_BIND=0.0.0.0
ENV PULSEDBA_HOME=/data
VOLUME /data
EXPOSE 7654
CMD ["node", "packages/server/dist/index.js"]
