FROM node:22-bookworm-slim

ENV HOST=0.0.0.0 \
    CHROME_CHANNEL=chromium \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npx playwright-core install --with-deps chromium \
 && mkdir data && chown node:node data
# Owned by root: the app's own files can't be changed by the user it runs as. Only data/ is writable.
COPY . .

# Not root: the browser in here opens pages from the open web.
USER node
EXPOSE 4100
CMD ["node", "server.js"]
