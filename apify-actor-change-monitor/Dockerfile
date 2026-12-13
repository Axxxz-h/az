# Playwright/Chromium base image so the optional screenshot event works.
# HTTP-only runs do not launch a browser.
#
# PINNING: the base-image tag encodes the Playwright version
# (<node-major>-<playwright-version>, here 22-1.66.0) and its suffix MUST
# match the exact "playwright" version
# in package.json. Bump both together; a mismatch means the npm package
# looks for a browser revision the image does not contain. Verify the tag
# exists on Docker Hub before building (see DEPLOY.md).
FROM apify/actor-node-playwright-chrome:22-1.66.0

COPY package*.json ./
# npm ci: reproducible install from the lockfile. --ignore-scripts keeps
# Playwright from downloading its own browser; the base image provides it.
RUN npm --quiet set progress=false \
    && npm ci --omit=dev --ignore-scripts \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev || true)

COPY . ./

CMD ["node", "src/main.js"]
