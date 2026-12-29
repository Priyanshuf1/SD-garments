# ALLEYRICH Automated Backup & Disaster Recovery

## What Runs Automatically
1. **Daily verified full backup (`.github/workflows/backup.yml`)**
   - Schedule: daily at **21:00 UTC (02:30 IST)**, plus manual **Run workflow** trigger in GitHub Actions.
   - Backs up **PostgreSQL (`alleyrich-db` via `pg_dump -Fc`)**, **`data/`**, **`assets/uploads/`**, and **`assets/videos/`**.
   - Verifies **SHA-256 checksums**, gzip/tar readability, and `pg_restore --file=/dev/null` before publishing or pruning.
   - Refuses to start if EC2 free disk space drops below **1024 MB**.
   - Keeps **7 days** of verified backups in `/home/ubuntu/backups` on EC2.
2. **Pre-deploy rollback backup (`.github/workflows/ci-cd.yml`)**
   - Before every push to `main` deploys, takes a verified `postgres.dump` alongside the JSON & review-photo snapshot under `~/SD-garments-data-backup/<timestamp>/` (retains last 10 deploys).

## Activating Off-Site Encrypted Backups (3-2-1 Rule)
Local EC2 backups protect against bad deploys, accidental deletes, and database bugs—**not** against EC2 instance/disk loss or compromise. Add these **GitHub Repository Secrets** (`Settings -> Secrets and variables -> Actions`) to enable automatic encrypted off-site uploads with zero code changes:

- `BACKUP_S3_BUCKET` — bucket name (AWS S3 in `ap-south-1`, or Cloudflare R2 which includes 10 GB free)
- `BACKUP_S3_REGION` — e.g. `ap-south-1` (AWS S3) or `auto` (Cloudflare R2)
- `BACKUP_S3_ENDPOINT` — leave unset for AWS S3; set `https://<account-id>.r2.cloudflarestorage.com` for Cloudflare R2
- `BACKUP_AWS_ACCESS_KEY_ID` — bucket-scoped write-only IAM / R2 token key ID
- `BACKUP_AWS_SECRET_ACCESS_KEY` — matching secret key
- `BACKUP_ENCRYPTION_PASSPHRASE` — strong random passphrase (store a copy offline in your password manager!) used for client-side AES-256-CBC (PBKDF2) encryption before leaving EC2

*(Enable bucket **Versioning** + a **30–90 day Lifecycle Expiration rule** + **Block Public Access** on S3/R2.)*

## Restore Commands
### 1. From an EC2 local backup
```bash
# Restore files into a NEW empty directory first (never overwrite live blindly)
bash scripts/backup_db.sh restore-files /home/ubuntu/backups/alleyrich-full-<TIMESTAMP> /tmp/restore-check

# Verify & restore PostgreSQL into a DISPOSABLE test database first
sudo docker exec -i alleyrich-db pg_restore --exit-on-error --single-transaction --no-owner \
  -U "$DB_USER" -d restore_test_db < /home/ubuntu/backups/alleyrich-full-<TIMESTAMP>/postgres.dump
```

### 2. Decrypting an off-site encrypted backup
```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in postgres.dump.enc -out postgres.dump
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in files.tar.gz.enc -out files.tar.gz
sha256sum -c SHA256SUMS.plain
```

## Notes
- Backups never upload customer PII to GitHub Artifacts.
- Redis cache and `.env` secrets are intentionally excluded (store `.env` secrets separately in a password manager / AWS Secrets Manager).
- Test a real restore into a fresh test database **once a month**.
