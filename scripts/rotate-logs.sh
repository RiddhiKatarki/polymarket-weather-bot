#!/usr/bin/env bash
# Rotate cron-*.log when they exceed 10MB. Mirrors logger.ts rotation
# for bot.log: 10MB threshold, one backup (.log.1), no compression.
# Total cap per file: ~20MB. Invoked daily via crontab.
#
# Matches logger.ts:23-34 exactly:
#   rm -f "$f.1"   ≡ fs.unlinkSync(backup)
#   mv "$f" "$f.1" ≡ fs.renameSync(LOG_FILE, backup)
#   : > "$f"       ≡ next appendFileSync creates fresh file
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)/logs"
MAX=$((10 * 1024 * 1024))  # 10MB — matches logger.ts MAX_LOG_SIZE
for f in "$DIR/cron-scan.log" "$DIR/cron-monitor.log"; do
  [ -f "$f" ] || continue
  size=$(stat -c%s "$f" 2>/dev/null || echo 0)
  if [ "$size" -gt "$MAX" ]; then
    [ -f "$f.1" ] && rm -f "$f.1"   # drop old backup (matches logger.ts)
    mv "$f" "$f.1"                    # current -> backup
    : > "$f"                          # fresh empty file
  fi
done
