#!/usr/bin/env bash
# Vercel: 0 skips, 1 builds. Never infer the push range from HEAD^.
base=${VERCEL_GIT_PREVIOUS_SHA:-}
[[ $base =~ ^[0-9a-f]{40}$ && $base != 0000000000000000000000000000000000000000 ]] || exit 1
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  # Vercel's shallow checkout can omit the last successful deployment.
  GIT_TERMINAL_PROMPT=0 timeout 20 git fetch --quiet --no-tags --depth=1     https://github.com/dntprbs-maker/Clean-Manager.git "$base" || exit 1
fi
git cat-file -e "$base^{commit}" || exit 1
# Changes to the filter itself must deploy.
git diff --quiet "$base" HEAD -- .github/vercel-ignore.sh functions/lib/moneyExpression.js functions/lib/settlement.js functions/lib/appRecurrence.js functions/lib/eventReminderTimes.js || exit 1
git diff --quiet "$base" HEAD -- .   ':(top,exclude)android' \
  ':(top,exclude)attendance' \
  ':(top,exclude)docs' \
  ':(top,exclude)test' \
  ':(top,exclude)resources' \
  ':(top,exclude)functions' \
  ':(top,exclude)firestore.rules' \
  ':(top,exclude)firestore.indexes.json' \
  ':(top,exclude)firebase.json' \
  ':(top,exclude).firebaserc' \
  ':(top,exclude)capacitor.config.json' \
  ':(top,exclude).claude' \
  ':(top,exclude)webdesigner-*' \
  ':(top,glob,exclude)*.md' \
  ':(top,exclude).github' || exit 1
echo "No website changes since $base"
exit 0
