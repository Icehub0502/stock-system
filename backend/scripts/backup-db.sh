#!/usr/bin/env bash
# Backup before a deploy. Files land in ~/db-backups on the server (outside the git checkout) and are
# verified before they get their final name.
#   - always: MySQL dump of the shop database (single transaction → consistent without locking tables)
#   - only with --photos: the uploads/ folder as a tar.gz. It is ~9 GB and growing, so ask for it only
#     before a change that moves, rewrites or deletes photo files.
# Refuses to start when the disk would be left with less than MIN_FREE_GB: a full disk stops MySQL
# writes on the live shop.
# Pruning: newest 14 database dumps and newest 2 uploads archives are kept.
#
# Usage on the server:   bash /var/www/stock-system/backend/scripts/backup-db.sh [label] [--photos]
#   label (optional) shows up in the file name, e.g. "pre-saas-phase1"
set -euo pipefail
umask 077 # backups hold customer data

DB_NAME="${DB_NAME:-champpower-stock2}"
APP_DIR="${APP_DIR:-/var/www/stock-system}"
OUT_DIR="${OUT_DIR:-$HOME/db-backups}"
MIN_FREE_GB="${MIN_FREE_GB:-5}"
KEEP_DUMPS=14
KEEP_PHOTO_ARCHIVES=2
LABEL=""
WITH_PHOTOS=0

usage() {
  echo "usage: backup-db.sh [label] [--photos]" >&2
  exit 2
}

for arg in "$@"; do
  case "$arg" in
    --photos) WITH_PHOTOS=1 ;;
    -*) usage ;;
    *)
      # the label becomes part of a file name
      if [ -n "$LABEL" ] || [[ ! "$arg" =~ ^[A-Za-z0-9._-]+$ ]]; then usage; fi
      LABEL="$arg"
      ;;
  esac
done
LABEL="${LABEL:-manual}"
STAMP="$(date +%Y%m%d-%H%M%S)"

PHOTOS_DIR="$APP_DIR/backend/uploads"
DUMP="$OUT_DIR/${DB_NAME}.${LABEL}.${STAMP}.sql.gz"
UPLOADS="$OUT_DIR/uploads.${LABEL}.${STAMP}.tar.gz"

# Newest first; prints nothing (and does not fail) when there is no match.
list_dumps() { ls -1t "$OUT_DIR/${DB_NAME}".*.sql.gz 2>/dev/null || true; }
list_photo_archives() { ls -1t "$OUT_DIR"/uploads.*.tar.gz 2>/dev/null || true; }

# Keeps the newest $1 of the files listed on stdin.
prune() { tail -n "+$(($1 + 1))" | xargs -r -d '\n' rm -f --; }

to_mb() { echo "$(($1 / 1024 / 1024)) MB"; }

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

if [ "$WITH_PHOTOS" = 1 ] && [ ! -d "$PHOTOS_DIR" ]; then
  echo "ERROR: photo folder not found: $PHOTOS_DIR" >&2
  exit 1
fi

# ---- free-space check, before anything is written ----
newest_dump="$(list_dumps | sed -n 1p)"
needed=0
if [ -n "$newest_dump" ]; then needed="$(stat -c %s "$newest_dump")"; fi
if [ "$WITH_PHOTOS" = 1 ]; then
  # photos are already compressed, so the archive ends up about as big as the folder
  needed=$((needed + $(du -sb "$PHOTOS_DIR" | cut -f1)))
fi
free="$(df --output=avail -B1 "$OUT_DIR" | tail -n 1 | tr -d ' ')"
reserve=$((MIN_FREE_GB * 1024 * 1024 * 1024))
if [ $((free - needed)) -lt "$reserve" ]; then
  echo "ERROR: not enough disk space, nothing was written." >&2
  echo "  free: $(to_mb "$free"), this backup: ~$(to_mb "$needed"), must stay free: $(to_mb "$reserve")" >&2
  if [ "$WITH_PHOTOS" = 1 ]; then echo "  run it without --photos to back up the database only" >&2; fi
  exit 1
fi

# An interrupted or failed run must not leave a half-written file behind.
trap 'rm -f -- "$DUMP.partial" "$UPLOADS.partial"' EXIT

# ---- database ----
echo "dumping database $DB_NAME ..."
sudo mysqldump --single-transaction --routines --triggers --default-character-set=utf8mb4 "$DB_NAME" | gzip -9 > "$DUMP.partial"

# a good dump ends with the mysqldump footer; a truncated one does not
if ! gunzip -c "$DUMP.partial" | tail -n 3 | grep "Dump completed" > /dev/null; then
  echo "ERROR: dump looks incomplete, removed" >&2
  exit 1
fi
mv -- "$DUMP.partial" "$DUMP"
list_dumps | prune "$KEEP_DUMPS"

# ---- photos ----
if [ "$WITH_PHOTOS" = 1 ]; then
  echo "archiving photos (takes several minutes) ..."
  tar_status=0
  tar -czf "$UPLOADS.partial" -C "$APP_DIR/backend" uploads || tar_status=$?
  # 1 = a photo was added while reading, which is normal on the live shop; 2 and up = real failure
  if [ "$tar_status" -gt 1 ]; then
    echo "ERROR: photo archive failed, removed (the database dump is fine: $DUMP)" >&2
    exit 1
  fi
  tar -tzf "$UPLOADS.partial" > /dev/null
  mv -- "$UPLOADS.partial" "$UPLOADS"
  list_photo_archives | prune "$KEEP_PHOTO_ARCHIVES"
elif [ -d "$PHOTOS_DIR" ]; then
  newest_archive="$(list_photo_archives | sed -n 1p)"
  if [ -n "$newest_archive" ]; then
    newer="$(find "$PHOTOS_DIR" -type f -newer "$newest_archive" | wc -l)"
    echo "photos not archived (use --photos); newest archive: $(basename "$newest_archive"), $newer photos added since"
  else
    echo "photos not archived (use --photos); there is no photo archive yet"
  fi
fi

echo "OK"
ls -lh "$DUMP"
if [ "$WITH_PHOTOS" = 1 ]; then ls -lh "$UPLOADS"; fi
df -h "$OUT_DIR" | tail -n 1
echo "row counts (sanity check):"
sudo mysql -N -e "SELECT 'customers', COUNT(*) FROM customers UNION ALL SELECT 'quotations', COUNT(*) FROM quotations UNION ALL SELECT 'receipts', COUNT(*) FROM receipts UNION ALL SELECT 'jobs', COUNT(*) FROM jobs UNION ALL SELECT 'stock_items', COUNT(*) FROM stock_items;" "$DB_NAME"
