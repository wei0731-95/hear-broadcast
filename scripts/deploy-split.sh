#!/bin/sh
# 在伺服器上更新乘客端與站務端：拉最新的程式 → 建置兩個映像檔 → 重啟兩個容器 → 確認兩個容器都正常。
# 用法（在 repo 根目錄）：sh scripts/deploy-split.sh
# 第一次部署前的準備（站務端密碼、反向代理）見 README「分開部署到自己的伺服器」。
# 可在 .env 或環境變數設定：RX_PORT、STATION_PORT；SKIP_PULL=1 不拉新程式，直接部署目前的檔案。
set -eu
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

# 站務端一定要有密碼：volume 不存在或裡面沒有密碼檔就停止（不要自動建立空的 volume）
AUTH_VOLUME=hear-broadcast-station-auth
if ! docker volume inspect "$AUTH_VOLUME" >/dev/null 2>&1 ||
  ! docker run --rm -v "$AUTH_VOLUME:/auth:ro" nginx:1.27-alpine test -s /auth/htpasswd; then
  echo "還沒有站務端密碼（Docker volume $AUTH_VOLUME 裡的 htpasswd）。" >&2
  echo "請先依 README「分開部署到自己的伺服器」第 1 步建立。" >&2
  exit 1
fi

if [ "${SKIP_PULL:-0}" != 1 ]; then
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "有未提交的修改，請先處理再部署（或用 SKIP_PULL=1 直接部署目前的檔案）。" >&2
    exit 1
  fi
  git pull --ff-only
fi

# 用 docker build 建置（不需要 buildx；docker compose build 需要）
docker build -t hear-broadcast-rx:latest --build-arg APP=passenger .
docker build -t hear-broadcast-station:latest --build-arg APP=station --build-arg NGINX_CONF=nginx-station.conf .

compose="docker compose -f docker-compose.split.yml"
$compose up -d --no-build --force-recreate --remove-orphans
docker image prune -f >/dev/null

# 等 nginx 啟動後檢查（/healthz 不需要密碼）
for svc in rx station; do
  ok=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if $compose exec -T "$svc" wget -qO- http://127.0.0.1/healthz >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 1
  done
  if [ "$ok" = 1 ]; then
    echo "✓ $svc 正常"
  else
    echo "✗ $svc 沒有回應，請執行 $compose logs $svc 查看" >&2
    exit 1
  fi
done
echo "部署完成：$(git log -1 --format='%h %s')"
