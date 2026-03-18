set -euo pipefail

target="$RUNNER_TEMP/ci-cd-output"
for branch in ci-cd-output pool-market-data; do
    printf 'CI output: looking for branch %s.\n' "$branch"
    if git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null; then
        git fetch --no-tags origin "refs/heads/$branch"
        git worktree add --detach "$target" FETCH_HEAD
        printf 'CI output: opened branch %s.\n' "$branch"
        break
    else
        status=$?
        if [ "$status" -ne 2 ]; then
            printf 'CI output: lookup failed for %s (exit %s).\n' "$branch" "$status" >&2
            exit "$status"
        fi
    fi
done
if [ ! -d "$target" ]; then
    printf 'CI output: initializing branch ci-cd-output.\n'
    git worktree add --detach --no-checkout "$target" HEAD
    git -C "$target" switch --orphan ci-cd-output
fi
printf 'CI_OUTPUT_TARGET=%s\n' "$target" >> "$GITHUB_ENV"
