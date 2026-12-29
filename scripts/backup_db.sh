#!/usr/bin/env bash
# Run from the Compose host. See BACKUP_AND_RECOVERY.md for recovery drills.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
container=${DB_CONTAINER:-alleyrich-db}
if [[ ${USE_SUDO_DOCKER:-no} == yes ]]; then
  run_docker=(sudo -n docker)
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
dir=${BACKUP_DIR:-$HOME/backups}
mkdir -p "$dir"
dir=$(cd "$dir" && pwd -P)
case "$dir/" in "$root/"*) echo "Choose a backup folder outside the store" >&2; exit 1;; esac
exec 9>"$dir/.backup.lock"
flock -n 9 || { echo "Backup locked" >&2; exit 1; }

# Guard against filling disk when invoked directly outside backup.yml.
min_free_mb=${BACKUP_MIN_FREE_MB:-256}
free_mb=$(df -Pm "$dir" | awk 'NR==2 {print $4}')
if [[ ${free_mb:-0} -lt $min_free_mb ]]; then
  echo "Insufficient free disk in $dir (${free_mb:-0} MB < ${min_free_mb} MB)" >&2
  exit 1
fi

# Clean up stale .partial.* dirs (>2 days old) left behind by crashed/OOM'd runs.
find "$dir" -maxdepth 1 -type d -name '.partial.*' -mtime +2 -exec rm -rf -- {} + 2>/dev/null || true

stage=$(mktemp -d "$dir/.partial.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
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

# Retry GNU tar exit code 1 ("file changed as we read it") up to 3 attempts; fail immediately on >=2.
tar_ok=0
for attempt in 1 2 3; do
  set +e
  tar -C "$root" --exclude=data/backups --exclude=data/otps.json --exclude='*.tmp' --exclude='*.lock' -czf files.tar.gz "${paths[@]}"
  tar_rc=$?
  set -e
  if [[ $tar_rc -eq 0 ]]; then
    tar_ok=1
    break
  elif [[ $tar_rc -eq 1 && $attempt -lt 3 ]]; then
    echo "WARNING: tar reported file change on attempt $attempt/3; retrying..." >&2
    rm -f -- files.tar.gz
    sleep 1
  elif [[ $tar_rc -eq 1 ]]; then
    echo "WARNING: tar reported file change on final attempt $attempt/3; validating archive integrity..." >&2
    tar_ok=1
    break
  else
    echo "ERROR: tar failed with exit code $tar_rc" >&2
    exit "$tar_rc"
  fi
done
[[ $tar_ok -eq 1 ]] || exit 1

sha256sum "${files[@]}" > SHA256SUMS
verify "$stage"
dest="$dir/alleyrich-$kind-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}"
cd "$dir"
mv -T "$stage" "$dest"
echo "Verified $kind backup: $dest"

# Only prune complete, checksum-valid matching generations older than retention_days.
# Never let one corrupted historical backup break future daily backups.
retention_days=${BACKUP_RETENTION_DAYS:-7}
if [[ ${PRUNE_BACKUPS:-no} == yes ]]; then
  for old in "$dir"/alleyrich-"$kind"-????????T??????Z-????????; do
    [[ -d "$old" && ! -L "$old" && "$old" != "$dest" && -f "$old/SHA256SUMS" ]] || continue
    [[ -n $(find "$old" -maxdepth 0 -mtime +"$retention_days" -print) ]] || continue
    if (cd "$old" && sha256sum --strict --status -c SHA256SUMS); then
      rm -f -- "$old/files.tar.gz" "$old/postgres.dump" "$old/SHA256SUMS"
      rmdir "$old" || echo "WARNING: Could not remove non-empty backup dir $old" >&2
    else
      echo "WARNING: Skipping prune of corrupted backup (preserved for inspection): $old" >&2
    fi
  done
fi
