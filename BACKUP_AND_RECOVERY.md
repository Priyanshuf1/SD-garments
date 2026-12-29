# ALLEYRICH Automated Backup & Disaster Recovery

## What Runs Automatically
1. **Daily verified & encrypted off-site backup (`.github/workflows/backup.yml`)**
   - Schedule: daily at **21:00 UTC (02:30 IST)**, plus manual **Run workflow** trigger in GitHub Actions.
   - Backs up **PostgreSQL (`alleyrich-db` via `pg_dump -Fc`)**, **`data/`** (excluding transient `data/otps.json`), **`assets/uploads/`**, and **`assets/videos/`**.
   - Self-heals low disk (`< 2048 MB` free) by pruning dangling images and `>24h` BuildKit cache before dumping, and refuses to start if `< 1024 MB` remains.
   - Verifies **SHA-256 checksums**, gzip/tar readability, and `pg_restore --file=/dev/null` before publishing or pruning.
   - Retries GNU `tar` exit code `1` ("file changed as we read it") up to 3 attempts, cleans stale `.partial.*` / `.upload.*` dirs (`>2d`), and never lets one corrupted old (`>7d`) local backup abort future backups.
   - Encrypts client-side with **AES-256-CBC (PBKDF2, 200,000 iterations)** and writes **`AUTHENTICATION.hmac`** (HMAC-SHA256 over `SHA256SUMS.enc`, `SHA256SUMS.plain`, and `manifest.json`) without putting secrets on argv.
   - Uploads data + integrity files FIRST with `--sse AES256`, verifies exact byte sizes via `s3api list-objects-v2` (compatible with a blind write-only IAM key), and uploads **`manifest.json` LAST** as the atomic commit marker.
   - Fails closed if any of the 5 required off-site secrets is missing (unless repo variable `ALLOW_LOCAL_ONLY_BACKUP=true` is explicitly set).
   - Fails the workflow (after S3 upload succeeds) if EC2 disk usage hits **≥90%** so GitHub sends an email alert; warns at **≥80%**.
   - Keeps **7 days** locally in `$HOME/backups` on EC2 and **30 days** encrypted in AWS S3 (`ap-south-1`).

2. **Pre-deploy rollback backup (`.github/workflows/ci-cd.yml`)**
   - Serialized via job-level concurrency (`production-deploy`) so simultaneous pushes never race on EC2.
   - Before every push to `main` deploys, takes a verified `postgres.dump` alongside the JSON & review-photo snapshot under `~/SD-garments-data-backup/<timestamp>/` (retains last 10 deploys).

## Off-Site Security Architecture (AWS S3 `ap-south-1`)
- **Bucket:** `alleyrich-prod-backups-561598983953` (prefix `alleyrich/<generation>/`)
- **Hardening:** All 4 Public Access Block flags ON, `BucketOwnerEnforced`, Versioning Enabled, SSE-S3 (`AES256`, Bucket Key ON), Lifecycle 30d current / 30d noncurrent / 2d abort multipart / expired delete-marker cleanup.
- **Bucket Policy:** Denies non-HTTPS (`aws:SecureTransport: false`), denies public canned ACLs, and explicitly denies delete/policy/lifecycle/versioning tampering by `alleyrich-backup-uploader`.
- **IAM Key (`alleyrich-backup-uploader`):** Blind **write-only** (`s3:PutObject` + `s3:AbortMultipartUpload` on `alleyrich/*`, `s3:ListBucket` scoped strictly to `s3:prefix: alleyrich/*`). **No `s3:GetObject`, no `s3:DeleteObject*`.**
- **GitHub Repository Secrets:**
  - `BACKUP_S3_BUCKET`
  - `BACKUP_S3_REGION` (`ap-south-1`)
  - `BACKUP_AWS_ACCESS_KEY_ID`
  - `BACKUP_AWS_SECRET_ACCESS_KEY`
  - `BACKUP_ENCRYPTION_PASSPHRASE` (store offline in your password manager — losing it makes S3 backups unrecoverable!)
  - Optional: `BACKUP_S3_ENDPOINT` (leave unset for AWS S3)

## Restore Commands
### 1. From an EC2 local backup
```bash
# Restore files into a NEW empty directory first (never overwrite live blindly)
bash scripts/backup_db.sh restore-files "$HOME/backups/alleyrich-full-<TIMESTAMP>" /tmp/restore-check

# Verify & restore PostgreSQL into a DISPOSABLE test database first
sudo docker exec -i alleyrich-db pg_restore --exit-on-error --single-transaction --no-owner \
  -U "$DB_USER" -d restore_test_db < "$HOME/backups/alleyrich-full-<TIMESTAMP>/postgres.dump"
```

### 2. From AWS S3 (use an admin/recovery AWS login, NOT the EC2 write-only key)
```bash
mkdir -p /tmp/s3-restore && cd /tmp/s3-restore && chmod 700 /tmp/s3-restore
aws s3 cp "s3://<BACKUP_S3_BUCKET>/alleyrich/<GENERATION>/" . --recursive

# 1) Verify encrypted file checksums
sha256sum --strict -c SHA256SUMS.enc

# 2) Verify HMAC-SHA256 authentication (if AUTHENTICATION.hmac is present)
read -rsp "Backup passphrase: " BACKUP_ENCRYPTION_PASSPHRASE; echo
export BACKUP_ENCRYPTION_PASSPHRASE
python3 - <<'PY'
import hashlib, hmac, os, sys
key = os.environ["BACKUP_ENCRYPTION_PASSPHRASE"].encode("utf-8")
for line in open("AUTHENTICATION.hmac", encoding="utf-8"):
    expected, name = line.strip().split(None, 1)
    with open(name, "rb") as fh:
        actual = hmac.new(key, fh.read(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, actual):
        sys.exit(f"HMAC MISMATCH: {name}")
print("HMAC OK")
PY

# 3) Decrypt (using env var, never argv/history) and verify plaintext checksums
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in postgres.dump.enc -out postgres.dump -pass env:BACKUP_ENCRYPTION_PASSPHRASE
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in files.tar.gz.enc -out files.tar.gz -pass env:BACKUP_ENCRYPTION_PASSPHRASE
unset BACKUP_ENCRYPTION_PASSPHRASE
sha256sum --strict -c SHA256SUMS.plain
```

## Notes
- Backups never upload customer PII to GitHub Artifacts.
- Redis cache and `.env` secrets are intentionally excluded (`.env` is rebuilt automatically from GitHub Secrets on deploy via `ci-cd.yml`; keep a copy in your password manager too).
- Verify a real restore into a fresh test database **once a month**.
