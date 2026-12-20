#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
project_root="$(cd -- "$script_dir/../../.." && pwd)"

export TEST_DB_HOST=127.0.0.1
export TEST_DB_USER=auto_novel
export TEST_DB_PASSWORD=auto-novel-test-password
export TEST_DB_NAME=auto_novel_test

container_id=$(docker run --rm --detach \
  --name "auto-novel-test-postgresql-$$" \
  --publish "$TEST_DB_HOST:${TEST_DB_PORT:-}:5432" \
  --env POSTGRES_USER="$TEST_DB_USER" \
  --env POSTGRES_PASSWORD="$TEST_DB_PASSWORD" \
  --env POSTGRES_DB="$TEST_DB_NAME" \
  --tmpfs /var/lib/postgresql/data \
  --volume "$project_root/sql/init.sql:/docker-entrypoint-initdb.d/init.sql:ro" \
  --health-cmd 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  --health-interval 1s --health-timeout 5s --health-retries 15 \
  postgres:17-alpine)
trap 'docker stop -t 1 "$container_id" >/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for _ in {1..30}; do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$container_id")
  case "$status" in
    healthy|unhealthy) break ;;
  esac
  sleep 1
done
if [[ "$status" != healthy ]]; then
  docker logs "$container_id" >&2
  echo 'Test PostgreSQL did not become healthy' >&2
  exit 1
fi

address=$(docker port "$container_id" 5432/tcp)
export TEST_DB_PORT="${address##*:}"
cd "$project_root/apps/api"
go test -tags=integration ./tests -count=1 "$@"
