#!/usr/bin/env bash
# auto-checkpoint.sh
# Safely checkpoint and push settled working-tree changes on main to origin/main.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DRY_RUN=0
FORCE=0
NO_PUSH=0
MIN_IDLE_SEC=0
CUSTOM_MSG=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --force) FORCE=1; shift ;;
    --no-push) NO_PUSH=1; shift ;;
    --min-idle-sec)
      MIN_IDLE_SEC="${2:-0}"
      shift 2
      ;;
    --message|-m)
      CUSTOM_MSG="${2:-}"
      shift 2
      ;;
    --help|-h)
      cat <<'EOF'
Usage: ./scripts/auto-checkpoint.sh [options]
  --dry-run             Show what would be committed/pushed without modifying git
  --force               Skip the --min-idle-sec recent-write deferral check
  --no-push             Commit locally without pushing to origin main
  --min-idle-sec <N>    Defer if any changed file was modified within N seconds
  --message, -m <msg>   Override the generated commit subject
EOF
      exit 0
      ;;
    *)
      echo "[auto-checkpoint] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

cd "$REPO_ROOT"

if [ ! -d ".git" ]; then
  echo "[auto-checkpoint] Not a git repository: $REPO_ROOT" >&2
  exit 1
fi

LOCK_FILE=".git/auto-checkpoint.lock"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[auto-checkpoint] Another auto-checkpoint run is already active; skipping."
  exit 0
fi

# Abort cleanly if merge/rebase/cherry-pick is in progress
for marker in .git/MERGE_HEAD .git/REBASE_HEAD .git/CHERRY_PICK_HEAD .git/rebase-merge .git/rebase-apply; do
  if [ -e "$marker" ]; then
    echo "[auto-checkpoint] Git operation in progress ($marker); skipping."
    exit 0
  fi
done

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
if [ "$BRANCH" != "main" ]; then
  echo "[auto-checkpoint] Current branch is '$BRANCH' (not 'main'); skipping."
  exit 0
fi

STATUS_LINES="$(git -c core.quotePath=false status --porcelain -uall)"
HAS_DIRTY=0
if [ -n "$STATUS_LINES" ]; then
  HAS_DIRTY=1
fi

AHEAD_COUNT="$(git rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0)"

if [ "$HAS_DIRTY" -eq 0 ] && [ "$AHEAD_COUNT" -eq 0 ]; then
  echo "[auto-checkpoint] Clean & synced with origin/main."
  exit 0
fi

if [ "$HAS_DIRTY" -eq 1 ]; then
  NOW_EPOCH="$(date +%s)"
  CANDIDATE_FILES=()

  while IFS= read -r line; do
    [ -z "$line" ] && continue
    xy="${line:0:2}"
    path_part="${line:3}"
    if [[ "$xy" == *R* ]] && [[ "$path_part" == *" -> "* ]]; then
      path_part="${path_part##* -> }"
    fi
    CANDIDATE_FILES+=("$path_part")
  done <<< "$STATUS_LINES"

  # Idle-window guard so active AI/editor writes are never committed mid-edit
  if [ "$FORCE" -eq 0 ] && [ "$MIN_IDLE_SEC" -gt 0 ]; then
    NEWEST_AGE=""
    NEWEST_FILE=""
    for f in "${CANDIDATE_FILES[@]}"; do
      [ -e "$f" ] || continue
      mtime="$(stat -c %Y "$f" 2>/dev/null || echo 0)"
      age=$(( NOW_EPOCH - mtime ))
      if [ "$age" -lt "$MIN_IDLE_SEC" ]; then
        if [ -z "$NEWEST_AGE" ] || [ "$age" -lt "$NEWEST_AGE" ]; then
          NEWEST_AGE="$age"
          NEWEST_FILE="$f"
        fi
      fi
    done
    if [ -n "$NEWEST_AGE" ]; then
      echo "[auto-checkpoint] Recent write detected (${NEWEST_AGE}s ago on '$NEWEST_FILE'); deferring to next tick."
      exit 0
    fi
  fi

  # Secret & artifact safety gate
  FORBIDDEN_PATH_RE='(^|/)\.env(\.|$)|\.apk$|\.jks$|\.keystore$|\.pem$|\.key$|(^|/)\.cluster/|(^|/)inventory/nodes\.json$|(^|/)inventory/apps\.local\.json$|(^|/)result\.json$|privacy-denylist\.txt$'
  SECRET_CONTENT_RE='BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|ghp_[A-Za-z0-9]{20}|AIzaSy[A-Za-z0-9_-]{20}|CLUSTER_TOKEN=[0-9a-fA-F]{32,}|(^|[^a-zA-Z0-9_])psk=["'\''][^"'\'']{6,}["'\'']'

  for f in "${CANDIDATE_FILES[@]}"; do
    if [[ "$f" =~ $FORBIDDEN_PATH_RE ]]; then
      echo "[auto-checkpoint] BLOCKED: Refusing to commit sensitive/artifact path: $f" >&2
      exit 1
    fi
    if [ "$f" = "scripts/auto-checkpoint.sh" ] || [ "$f" = "scripts/privacy-audit.js" ]; then
      continue
    fi
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      fsize="$(stat -c %s "$f" 2>/dev/null || echo 0)"
      if [ "$fsize" -gt 0 ] && [ "$fsize" -le 2097152 ]; then
        if grep -Iq . "$f" 2>/dev/null && grep -qE "$SECRET_CONTENT_RE" "$f" 2>/dev/null; then
          echo "[auto-checkpoint] BLOCKED: Potential secret/private key detected in: $f" >&2
          exit 1
        fi
      fi
    fi
  done

  # Compute concise commit subject + body
  FILE_COUNT="${#CANDIDATE_FILES[@]}"
  AREAS="$(printf '%s\n' "${CANDIDATE_FILES[@]}" | awk -F/ '
    {
      if (NF == 1) area = $1;
      else if ($1 == "apps" || $1 == "shared" || $1 == "templates") area = $1 "/" $2;
      else area = $1;
      counts[area]++;
    }
    END {
      n = 0;
      for (a in counts) {
        printf "%d\t%s\n", counts[a], a;
      }
    }' | sort -rn | head -n 3 | awk -F'\t' '{print $2}' | paste -sd ',' - | sed 's/,/, /g')"

  SUBJECT="${CUSTOM_MSG:-chore(auto-save): checkpoint ${FILE_COUNT} file(s) (${AREAS:-repo})}"

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[auto-checkpoint] DRY RUN — would commit ${FILE_COUNT} file(s):"
    echo "  Subject: $SUBJECT"
    printf '  - %s\n' "${CANDIDATE_FILES[@]:0:25}"
    if [ "$FILE_COUNT" -gt 25 ]; then
      echo "  ... and $((FILE_COUNT - 25)) more"
    fi
    if [ "$NO_PUSH" -eq 0 ]; then
      echo "[auto-checkpoint] DRY RUN — would push 'main' to 'origin'."
    fi
    exit 0
  fi

  git add -A
  STAT_BODY="$(git diff --cached --stat | head -n 40)"
  git commit -m "$SUBJECT" -m "$STAT_BODY"
  echo "[auto-checkpoint] Committed: $SUBJECT"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "[auto-checkpoint] DRY RUN — working tree clean; $AHEAD_COUNT local commit(s) waiting to push to origin/main."
  exit 0
fi

if [ "$NO_PUSH" -eq 0 ]; then
  if git push origin main; then
    echo "[auto-checkpoint] Pushed main -> origin/main."
  else
    echo "[auto-checkpoint] WARNING: Local commit saved, but 'git push origin main' failed." >&2
    exit 1
  fi
fi
