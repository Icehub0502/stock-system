#!/usr/bin/env bash
set -euo pipefail

# Before a deploy: does this deploy bring a release note for staff (backend/src/data/releases.json)
# that the server does not have yet? When it does not, ask before deploying without telling staff —
# a small fix may go out without a note, but that should be a choice, not an oversight.
#
#   scripts/check-release-notice.sh              asks the server which commit it runs (read-only: git rev-parse)
#   scripts/check-release-notice.sh <commit>     compares with that commit instead (no SSH)
#   scripts/check-release-notice.sh <commit> <to-deploy>   what is about to go out, when it is not HEAD
#
# Compares the notes of that commit with the notes of HEAD (or <to-deploy>). Exit 0 = go on (a new note is coming, or the
# answer was y). Exit 1 = stop. Without a terminal to answer in, it stops unless DEPLOY_WITHOUT_NOTICE=yes.
# Used by scripts/deploy.sh; run it by hand too when deploying with the commands on the server.

SSH_KEY="$HOME/.ssh/champpower_deploy"
SSH_HOST="ubuntu@103.230.123.62"
REMOTE_DIR="/var/www/stock-system"
NOTES_FILE="backend/src/data/releases.json"

cd "$(dirname "$0")/.."

TARGET="${2:-HEAD}"
if [ $# -ge 1 ]; then
  DEPLOYED="$1"
else
  DEPLOYED=$(ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_HOST" "git -C $REMOTE_DIR rev-parse HEAD")
fi
if ! git cat-file -e "${DEPLOYED}^{commit}" 2>/dev/null; then
  git fetch origin --quiet
fi

# release ids in the notes file of a commit (none when the file did not exist yet)
note_ids() {
  git show "$1:$NOTES_FILE" 2>/dev/null | node -e "
    let s = '';
    process.stdin.on('data', (d) => { s += d; }).on('end', () => {
      try { for (const r of JSON.parse(s || '[]')) console.log(r.id); } catch (e) { /* unreadable = none */ }
    });" || true
}

NEW_IDS=$(comm -13 <(note_ids "$DEPLOYED" | sort) <(note_ids "$TARGET" | sort))

if [ -n "$NEW_IDS" ]; then
  echo "==> Release notes staff will be asked to read after this deploy:"
  echo "$NEW_IDS" | sed 's/^/     /'
  exit 0
fi

echo "!! No new release note since the deploy on the server (${DEPLOYED:0:7})."
echo "   Staff will not be told about this deploy (add a note to $NOTES_FILE to tell them)."
if [ "${DEPLOY_WITHOUT_NOTICE:-}" = "yes" ]; then
  echo "   DEPLOY_WITHOUT_NOTICE=yes — going on without a note."
  exit 0
fi
if [ ! -t 0 ]; then
  echo "   No terminal to answer in: stopping. Set DEPLOY_WITHOUT_NOTICE=yes to deploy without a note." >&2
  exit 1
fi
read -r -p "   Deploy without telling staff? (y/N) " ANSWER
case "$ANSWER" in
  y|Y|yes|YES) exit 0 ;;
  *) echo "   Stopped." >&2; exit 1 ;;
esac
