#!/usr/bin/env bash
# Exercise the real dump and restore commands on a throwaway, network-isolated database.
set -euo pipefail
tmp=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
container=$(docker run --network none --detach -e POSTGRES_USER=drill -e POSTGRES_DB=source_store \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 24)" postgres:16-alpine)
for i in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U drill -d source_store >/dev/null; then break; fi
  sleep 1
done
sql() { docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U drill -d "$@"; }
sql source_store <init-db.sql
for file in migrations/*.up.sql; do sql source_store <"$file"; done
sql source_store <<'SQL'
INSERT INTO products (id,handle,title) VALUES ('sample','sample','Fixture');
INSERT INTO orders (id,total,payment_status) VALUES ('order1',1200,'Paid');
CREATE DATABASE restored;
SQL
mkdir -p "$tmp/store/scripts" "$tmp/store/data/review-photos"
cp scripts/backup_db.sh "$tmp/store/scripts/"
echo fixture > "$tmp/store/data/review-photos/sample"
export BACKUP_DIR="$tmp/backups" DB_CONTAINER="$container"
bash "$tmp/store/scripts/backup_db.sh"
set -- "$BACKUP_DIR"/alleyrich-full-*
bash "$tmp/store/scripts/backup_db.sh" restore-files "$1" "$tmp/check"
diff -r "$tmp/store/data" "$tmp/check/data"
docker exec -i "$container" pg_restore --exit-on-error --single-transaction --no-owner -U drill -d restored < "$1/postgres.dump"
test "$(sql restored -Atc "SELECT title FROM products WHERE id='sample'")" = Fixture
test "$(sql restored -Atc "SELECT count(*) FROM orders WHERE id='order1' AND payment_status='Paid' AND total=1200")" = 1
echo 'PASS PostgreSQL and file restore'
