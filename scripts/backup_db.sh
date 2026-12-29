#!/usr/bin/env bash
# Run from the Compose host. See PRODUCTION_READINESS.md for the recovery drill.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
container=${DB_CONTAINER:-alleyrich-db}
if [[ ${USE_SUDO_DOCKER:-no} == yes ]]; then
  run_docker=(sudo docker)
else
  run_docker=(docker)
fi

verify() (
  cd "$1"
  grep -q ' [ *]files\.tar\.gz$' SHA256SUMS
  if [[ -e postgres.dump ]]; then grep -q ' [ *]postgres\.dump$' SHA256SUMS; fi
  sha256sum --strict -c SHA256SUMS
  gzip -t files.tar.gz
  tar -tzf files.tar.gz >/dev/null
  if [[ -e postgres.dump ]]; then
    "${run_docker[@]}" exec -i "$container" pg_restore --file=/dev/null < postgres.dump
  fi
)

if [[ ${1:-} == restore-files ]]; then
  [[ $# == 3 ]] || exit 2
  verify "$2"
  mkdir -- "$3"
  tar --no-same-owner -xzf "$2/files.tar.gz" -C "$3"
  exit
fi
[[ $# == 0 || ( $# == 1 && $1 == files-only ) ]] || exit 2
dir=${BACKUP_DIR:-/home/ubuntu/backups}
mkdir -p "$dir"
dir=$(cd "$dir" && pwd -P)
case "$dir/" in "$root/"*) echo "Choose a backup folder outside the store" >&2; exit 1;; esac
mkdir "$dir/.running" || { echo "Backup locked" >&2; exit 1; }
trap 'rmdir "$dir/.running"' EXIT
stage=$(mktemp -d "$dir/.partial.XXXXXXXX")
cd "$stage"
files=(files.tar.gz)
kind=files
if [[ $# == 0 ]]; then
  kind=full
  "${run_docker[@]}" exec "$container" sh -ec 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > postgres.dump
  test -s postgres.dump
  files+=(postgres.dump)
fi
paths=(data)
for path in assets/uploads assets/videos; do
  if [[ -d "$root/$path" ]]; then paths+=("$path"); fi
done
tar -C "$root" --exclude=data/backups --exclude='*.tmp' --exclude='*.lock' -czf files.tar.gz "${paths[@]}"
sha256sum "${files[@]}" > SHA256SUMS
verify "$stage"
dest="$dir/alleyrich-$kind-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}"
cd "$dir"
mv -T "$stage" "$dest"
echo "Verified $kind backup: $dest"
# Only prune complete, matching generations when explicitly enabled.
retention_days=${BACKUP_RETENTION_DAYS:-7}
if [[ ${PRUNE_BACKUPS:-no} == yes ]]; then
  for old in "$dir"/alleyrich-"$kind"-????????T??????Z-????????; do
    [[ -d "$old" && ! -L "$old" && "$old" != "$dest" && -f "$old/SHA256SUMS" ]] || continue
    [[ -n $(find "$old" -maxdepth 0 -mtime +"$retention_days" -print) ]] || continue
    (cd "$old"; sha256sum --status -c SHA256SUMS && rm -- "${files[@]}" SHA256SUMS)
    rmdir "$old"
  done
fi
