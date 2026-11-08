FROM node:22-bookworm-slim

ENV HOST=0.0.0.0 \
    CHROME_CHANNEL=chromium \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npx playwright-core install --with-deps chromium \
 && mkdir data && chown node:node data
COPY --chown=node:node . .

# Not root: the browser in here opens pages from the open web.
USER node
EXPOSE 4100
CMD ["node", "server.js"]
