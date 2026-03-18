set -euo pipefail

target="$RUNNER_TEMP/ci-cd-output"
ref=refs/heads/ci-cd-output
if git ls-remote --exit-code origin "$ref" >/dev/null; then
    git fetch --no-tags origin "$ref"
    git worktree add --detach "$target" FETCH_HEAD
else
    status=$?
    if [ "$status" -ne 2 ]; then
        printf 'CI output: lookup failed (exit %s).\n' "$status" >&2
        exit "$status"
    fi
    printf 'CI output: initializing branch ci-cd-output.\n'
    git worktree add --detach --no-checkout "$target" HEAD
    git -C "$target" switch --orphan ci-cd-output
fi
printf 'CI_OUTPUT_TARGET=%s\n' "$target" >> "$GITHUB_ENV"
