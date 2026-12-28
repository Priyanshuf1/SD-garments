#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export BACKUP_DIR="$tmp/out"
mkdir -p "$tmp/shop"/{scripts,data/review-photos,assets/uploads}
cp scripts/backup_db.sh "$tmp/shop/scripts/"
cd "$tmp/shop"
echo '[]' >data/orders.json
echo sample >data/review-photos/a.jpg
echo upload >assets/uploads/a.jpg
docker(){ return 1; }
export -f docker
if bash scripts/backup_db.sh; then exit 1; fi
! compgen -G "$BACKUP_DIR/alleyrich-full-*" || exit 1
bash scripts/backup_db.sh files-only
set -- "$BACKUP_DIR"/alleyrich-files-*
bash scripts/backup_db.sh restore-files "$1" "$tmp/restore"
diff -r data "$tmp/restore/data"
diff -r assets "$tmp/restore/assets"
if bash scripts/backup_db.sh restore-files "$1" "$tmp/restore" 2>/dev/null; then exit 1; fi
echo damage >>"$1/files.tar.gz"
if bash scripts/backup_db.sh restore-files "$1" "$tmp/bad" 2>/dev/null; then exit 1; fi
test ! -e "$tmp/bad"
echo "PASS failed dump, isolated restore, overwrite refusal and damaged backup rejection"
