# 聽見廣播：多階段建置，最後以 nginx 提供靜態檔案（PWA）
#   兩端合一（#/rx、#/station 切換）：docker compose up -d --build
#   分開部署：--build-arg APP=passenger 或 APP=station（見 docker-compose.split.yml）
FROM node:22-alpine AS build
# passenger、station，或留空（兩端合一）
ARG APP=
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# Docker 版部署在網站根目錄
ENV VITE_BASE=/
RUN if [ -n "$APP" ]; then npx vite build --mode "$APP" && rm -rf dist && mv "dist-$APP" dist; else npx vite build; fi

FROM nginx:1.27-alpine
# 站務端用 nginx-station.conf（要帳號密碼）
ARG NGINX_CONF=nginx.conf
COPY docker/nginx-locations.conf /etc/nginx/hb-locations.conf
COPY docker/${NGINX_CONF} /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1/healthz >/dev/null || exit 1
