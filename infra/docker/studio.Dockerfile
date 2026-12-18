# Studio — the browser application, built once and served as static files (#710).
#
#   docker build -f infra/docker/studio.Dockerfile -t atlas/studio:dev .
#
# Studio is the one workspace the service image leaves out (infra/docker/Dockerfile): it is not a
# Node process but an Angular build, and its toolchain has no place in a server image. So it has
# this image of its own: a build stage that runs the production compile, and an unprivileged nginx
# that serves the result and nothing else.
#
# The image is the same for every site. Studio calls its own origin — `/api`, `/auth`, `/media`,
# `/ws` — and the Ingress in front sends those to the gateway and the WebSocket service, so there is
# no URL, key or environment to bake in.

# ---- build ------------------------------------------------------------------
FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY libs ./libs
COPY apps/studio ./apps/studio
# Studio and the libraries it imports, with their dev dependencies: the Angular compiler is one.
RUN npm ci --ignore-scripts --workspace=@atlas/studio
RUN npm run build -w @atlas/studio

# ---- runtime ----------------------------------------------------------------
# Runs as uid 101 and listens on 8080: nothing here needs root or a privileged port. It writes only
# to /tmp (its pid and temp files), which the chart mounts as an emptyDir under a read-only root.
FROM nginxinc/nginx-unprivileged:stable-alpine AS runtime
COPY infra/docker/studio-nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/studio/dist/studio/browser /usr/share/nginx/html
EXPOSE 8080
