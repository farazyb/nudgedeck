#!/bin/sh
# Builds a clean Linux computer in a container, installs the packed NudgeDeck on it, restarts it,
# updates and uninstalls. Needs Docker and a privileged container, so run it on a throwaway machine.
# Usage: test/journey/linux.sh <folder with nudgedeck-<version>.tgz> <folder with the newer tarball>
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
current=$(cd "$1" && pwd)
next=$(cd "$2" && pwd)
name=nudgedeck-journey
docker build -q -t "$name" "$repo/test/journey"
docker rm -f "$name" >/dev/null 2>&1 || true
# JOURNEY_DOCKER can name narrower rights than --privileged, on a Docker that has them.
docker run -d --name "$name" ${JOURNEY_DOCKER:---privileged} --cgroupns=private \
  -v "$repo:/repo:ro" -v "$current:/current:ro" -v "$next:/next:ro" "$name" >/dev/null
trap 'docker rm -f "$name" >/dev/null' EXIT

ready() {
  for _ in $(seq 60); do
    docker exec "$name" test -S /run/user/1000/bus 2>/dev/null && return
    sleep 1
  done
  echo 'The container did not finish booting.' >&2
  exit 1
}
as_sam() {
  docker exec -u sam -e HOME=/home/sam -e XDG_RUNTIME_DIR=/run/user/1000 -e NUDGEDECK_JOURNEY=1 -w /repo "$name" sh -c "$1"
}
journey() {
  as_sam "node --experimental-strip-types test/journey/install.ts $1"
}

ready
as_sam 'npm install -g /current/nudgedeck-*.tgz'
journey fresh
docker restart "$name" >/dev/null
ready
journey restarted
journey 'update /next/nudgedeck-*.tgz'
journey remove
