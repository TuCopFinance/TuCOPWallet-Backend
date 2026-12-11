# VPS image (docker compose). Kept out of the repo root on purpose: a root
# Dockerfile would switch the Railway service from its auto-detected builder
# to Docker on the next deploy.
FROM node:20-alpine
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY . .
RUN yarn build
ENV NODE_ENV=production
# Sentry release. Pass with --build-arg GIT_SHA=$(git rev-parse HEAD).
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA
ENV DEPLOY_TARGET=vps
EXPOSE 3000
CMD ["yarn", "start"]
