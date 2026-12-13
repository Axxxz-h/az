# Playwright/Chromium base image so the optional screenshot event works.
# HTTP-only runs do not launch a browser.
FROM apify/actor-node-playwright-chrome:20

COPY package*.json ./
RUN npm --quiet set progress=false \
    && npm install --omit=dev --ignore-scripts \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev || true)

COPY . ./

CMD ["node", "src/main.js"]
