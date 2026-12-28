#!/bin/bash
set -euo pipefail
sha=$(git -C source rev-parse HEAD)
find_artifact() {
  gh api "repos/n8n-io/nod/actions/artifacts?per_page=100&name=$1" --jq '[.artifacts[]|select(.expired|not)][0].id // empty'
}
commits=$sha
if [ "$(git -C source log -1 --format=%H)" = "$sha" ]; then
  commits=$(gh api "repos/n8n-io/nod/commits?sha=$sha&per_page=30" --jq '.[].sha')
fi
inputs=(deployment/self-host src package.json pnpm-lock.yaml pnpm-workspace.yaml patches Dockerfile.browser Dockerfile.workspace index.html vite.config.ts tsconfig.json public scripts/css-imports.mjs docs/src/content/docs)
for commit in $commits; do
  id=$(find_artifact "nod-server-linux-amd64-$commit")
  if [ -n "$id" ]; then
    git -C source fetch -q --depth 1 origin "$commit"
    changed=$(git -C source diff --name-only "$commit" "$sha" -- "${inputs[@]}" | grep -v '^src/web/' || true)
    [ -n "$changed" ] && { echo "The bundle of $commit differs in: $changed" | head -20; break; }
    echo "Using the published bundle of $commit for $sha"
    gh api "repos/n8n-io/nod/actions/artifacts/$id/zip" > bundle.zip
    unzip -q bundle.zip -d published && rm bundle.zip
    gzip -dc published/*.tar.gz > bundle.tar
    exit 0
  fi
done
echo "Building the server images of $sha"
cd source
export NOD_IMAGE_TAG=$sha
label=org.opencontainers.image.revision=$sha
docker buildx build --load --file deployment/self-host/Dockerfile --tag "nod-server:$sha" --label "$label" . &
docker buildx build --load --file Dockerfile.browser --tag "nod-browser:$sha" --label "$label" . &
docker buildx build --load --file Dockerfile.workspace --tag "nod-workspace:$sha" --label "$label" . &
for job in $(jobs -p); do wait "$job"; done
pnpm install --frozen-lockfile --silent
node deployment/self-host/bundle.mjs .local/server-bundles
gzip -dc .local/server-bundles/*.tar.gz > ../bundle.tar
