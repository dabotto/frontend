set -euo pipefail

destination="$CI_OUTPUT_TARGET"
case "$1" in
    treasury-scan)
        root=data/treasury-scan
        files=(latest.json)
        message='Replace Treasury scan snapshot'
        ;;
    keeper)
        root=data/keeper
        files=(state.json latest.json recent.json)
        message='Update keeper timeline and status'
        ;;
    *) exit 1 ;;
esac
printf 'CI output: staging %s files for publication.\n' "$1"
for directory in "$destination/$root"/*/; do
    [ -d "$directory" ] && [ ! -L "${directory%/}" ] || continue
    chain_id="${directory%/}"
    chain_id="${chain_id##*/}"
    [[ "$chain_id" =~ ^[1-9][0-9]*$ ]] || continue
    for file in "${files[@]}"; do
        path="$root/$chain_id/$file"
        if [ -f "$destination/$path" ] && [ ! -L "$destination/$path" ]; then
            printf 'CI output: staging %s.\n' "$path"
            git -C "$destination" add -- "$path"
        fi
    done
    if [ "$1" = keeper ] && [ -f "$directory/timeline/index.json" ] && [ ! -L "$directory/timeline" ]; then
        path="$root/$chain_id/timeline"
        git -C "$destination" add -- ":(glob)$path/**/*.json"
    fi
done
if [ "$1" = keeper ]; then
    path="$root/workflow.json"
    if [ -f "$destination/$path" ] && [ ! -L "$destination/$path" ]; then
        printf 'CI output: staging %s.\n' "$path"
        git -C "$destination" add -- "$path"
    fi
fi
if git -C "$destination" diff --cached --quiet; then
    printf 'CI output: no changed files to publish.\n'
    exit 0
fi

git_output() {
    git -C "$destination" -c user.name=github-actions[bot] -c user.email=41898282+github-actions[bot]@users.noreply.github.com "$@"
}

ref=refs/heads/ci-cd-output
git_output commit -m "$message"
commit="$(git_output rev-parse HEAD)"
for attempt in 1 2 3; do
    printf 'CI output: publishing to ci-cd-output (attempt %s/3).\n' "$attempt"
    if git_output push origin "HEAD:$ref"; then
        printf 'CI output: publication completed.\n'
        exit 0
    fi
    if [ "$attempt" -eq 3 ]; then break; fi
    git_output fetch --no-tags origin "$ref"
    if git_output merge-base --is-ancestor "$commit" FETCH_HEAD; then exit 0; fi
    git_output switch --detach FETCH_HEAD
    git_output cherry-pick "$commit"
done
printf 'CI output: publication failed after three attempts.\n' >&2
exit 1
