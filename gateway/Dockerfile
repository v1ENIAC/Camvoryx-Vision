FROM node:24.24.0-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && mkdir /app/data && chown node:node /app/data
COPY server.mjs reports.mjs unified.mjs pc-release.mjs ./
COPY panel ./panel
USER node
ENV HOST=0.0.0.0 CAMVORYX_DB=/app/data/accounts.sqlite
EXPOSE 18741
CMD ["node", "server.mjs"]
