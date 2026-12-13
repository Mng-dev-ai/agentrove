#!/usr/bin/env bash
set -euo pipefail

image="$1"
name="agentrove-smoke-boot-$$-$RANDOM"
backend="$name-api"
redis="$name-redis"
deadline=180

readyz_probe=$(cat <<'EOF'
import json, sys, urllib.request
try:
    with urllib.request.urlopen("http://127.0.0.1:8080/api/v1/readyz", timeout=5) as r:
        body = json.load(r)
except OSError as e:
    print(f"readyz not ready: {e}")
    sys.exit(1)
checks = body["checks"]
if not (checks["database"]["ok"] and checks["redis"]["ok"]):
    print(f"readyz answered 200 with failing checks: {body}")
    sys.exit(2)
print(f"readyz: {body}")
EOF
)

login_probe=$(cat <<'EOF'
import json, os, sys, urllib.error, urllib.parse, urllib.request
form = urllib.parse.urlencode(
    {"username": os.environ["ADMIN_EMAIL"], "password": os.environ["ADMIN_PASSWORD"]}
).encode()
try:
    with urllib.request.urlopen(
        "http://127.0.0.1:8080/api/v1/auth/jwt/login", data=form, timeout=30
    ) as r:
        status, body = r.status, json.load(r)
except urllib.error.HTTPError as e:
    print(f"login failed: HTTP {e.code} {e.read().decode()}")
    sys.exit(1)
if status != 200 or not body.get("access_token"):
    print(f"login failed: HTTP {status} without an access_token")
    sys.exit(1)
print("login: HTTP 200 with an access_token")
EOF
)

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "Backend container logs:"
    docker logs "$backend" 2>&1 || true
  fi
  docker rm -f "$backend" "$redis" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$name" >/dev/null
docker run -d --name "$redis" --network "$name" redis:7 >/dev/null
docker run -d --name "$backend" --network "$name" \
  -e ENVIRONMENT=production \
  -e SECRET_KEY=smoke-secret-key-not-for-any-real-deploy \
  -e REDIS_URL="redis://$redis:6379/0" \
  -e ADMIN_EMAIL=admin@smoke.example.com \
  -e ADMIN_PASSWORD=smoke-admin-password \
  "$image" >/dev/null

SECONDS=0
until docker exec "$backend" python -c "$readyz_probe"; do
  if [ "$?" -eq 2 ]; then
    exit 1
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$backend")" != true ]; then
    echo "Backend container exited before readyz answered"
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "readyz did not answer within ${deadline}s"
    exit 1
  fi
  sleep 2
done

docker exec "$backend" python -c "$login_probe"
