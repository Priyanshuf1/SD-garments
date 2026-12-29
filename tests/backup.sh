#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export BACKUP_DIR="$tmp/out"
mkdir -p "$tmp/shop"/{scripts,data/review-photos,assets/uploads}
cp scripts/backup_db.sh "$tmp/shop/scripts/"
cd "$tmp/shop"
echo '[]' >data/orders.json
echo '{"ephemeral":true}' >data/otps.json
echo sample >data/review-photos/a.jpg
echo upload >assets/uploads/a.jpg
docker(){ return 1; }
export -f docker

# 1. Failed DB dump must fail cleanly and leave no alleyrich-full-* or .partial.* dir.
if bash scripts/backup_db.sh; then exit 1; fi
! compgen -G "$BACKUP_DIR/alleyrich-full-*" || exit 1
! compgen -G "$BACKUP_DIR/.partial.*" || exit 1

# 2. files-only backup must exclude transient data/otps.json and round-trip cleanly.
bash scripts/backup_db.sh files-only
set -- "$BACKUP_DIR"/alleyrich-files-*
bash scripts/backup_db.sh restore-files "$1" "$tmp/restore"
test ! -e "$tmp/restore/data/otps.json"
diff -r --exclude=otps.json data "$tmp/restore/data"
diff -r assets "$tmp/restore/assets"

# 3. Restore must refuse overwriting an existing dir.
if bash scripts/backup_db.sh restore-files "$1" "$tmp/restore" 2>/dev/null; then exit 1; fi

# 4. Corrupt old (>7d) backup must NOT break new backups during PRUNE_BACKUPS=yes,
#    and stale .partial.* dirs (>2d) must be cleaned up automatically.
echo damage >>"$1/files.tar.gz"
touch -d '10 days ago' "$1"
stale_partial="$BACKUP_DIR/.partial.STALE123"
mkdir -p "$stale_partial"
touch -d '5 days ago' "$stale_partial"
sleep 1
PRUNE_BACKUPS=yes BACKUP_RETENTION_DAYS=7 bash scripts/backup_db.sh files-only
test ! -e "$stale_partial"
# Corrupted old dir should be preserved (warned), not cause failure.
test -d "$1"

# 5. Damaged backup must still be rejected on restore.
if bash scripts/backup_db.sh restore-files "$1" "$tmp/bad" 2>/dev/null; then exit 1; fi
test ! -e "$tmp/bad"
# A readable but unstable final generation must never be published.
before=$(find "$BACKUP_DIR" -maxdepth 1 -name 'alleyrich-*' | sort)
tar() {
  command tar "$@" || return $?
  if [[ $1 == -C ]]; then return 1; fi
}
export -f tar
if PRUNE_BACKUPS=yes bash scripts/backup_db.sh files-only; then exit 1; fi
unset -f tar
test "$before" = "$(find "$BACKUP_DIR" -maxdepth 1 -name 'alleyrich-*' | sort)"
! compgen -G "$BACKUP_DIR/.partial.*" || exit 1

echo "PASS failed dump, trap cleanup, otps exclusion, isolated restore, overwrite refusal, stale partial cleanup, non-fatal corrupt prune, and damaged backup rejection"
