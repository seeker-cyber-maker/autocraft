#!/bin/bash
# Builds the AutoCraft image on this machine and pushes it to a registry. No CI is involved.
#   AUTOCRAFT_REGISTRY=registry.example.com/team/autocraft deploy/container/build-push.sh [--no-push] [--toolchain NAME]
# Tags: the git commit (short sha) and `latest`. Refuses a dirty working tree, so a tag always
# names the code inside the image. Uses docker or podman, whichever is installed (docker first);
# DOCKER_HOST is honoured by both. --no-push builds only; AUTOCRAFT_REGISTRY is then optional
# and the local name is `autocraft`.
# --toolchain NAME builds the toolchain image deploy/container/Containerfile.NAME (rust-stable, node-24, ...)
# instead, tagged NAME and NAME-<commit>; register its digest with `envs set <env> --toolchain-image NAME=<ref>`.
# Extra build arguments go through BUILD_ARGS, for example BUILD_ARGS="--build-arg CLAUDE_CODE_VERSION=2.1.309".
set -euo pipefail

push=1
toolchain=
while [ "$#" -gt 0 ]; do
  case "$1" in
  --no-push) push=0 ;;
  --toolchain) toolchain="${2:-}"; shift ;;
  -h | --help) sed -n '2,10p' "$0"; exit 0 ;;
  *) echo "usage: build-push.sh [--no-push] [--toolchain NAME]" >&2; exit 2 ;;
  esac
  shift
done

cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

if [ -n "$toolchain" ] && ! { [[ "$toolchain" =~ ^[a-z0-9][a-z0-9.-]*$ ]] && [ -f "deploy/container/Containerfile.$toolchain" ]; }; then
  echo "no toolchain image $toolchain: deploy/container/Containerfile.$toolchain does not exist" >&2
  exit 2
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing to build: the working tree has uncommitted or untracked changes" >&2
  exit 1
fi
commit="$(git rev-parse --short=12 HEAD)"

if command -v docker >/dev/null; then engine=docker
elif command -v podman >/dev/null; then engine=podman
else echo "neither docker nor podman is installed" >&2; exit 1
fi

repo="${AUTOCRAFT_REGISTRY:-}"
if [ "$push" = 1 ] && [ -z "$repo" ]; then
  echo "AUTOCRAFT_REGISTRY is not set (for example registry.example.com/team/autocraft)" >&2
  exit 1
fi
repo="${repo:-autocraft}"

if [ -n "$toolchain" ]; then
  tags=("$repo:$toolchain-$commit" "$repo:$toolchain")
  echo "building ${tags[0]} with $engine"
  # BUILD_ARGS is split on spaces on purpose.
  # shellcheck disable=SC2086
  "$engine" build -f "deploy/container/Containerfile.$toolchain" ${BUILD_ARGS:-} -t "${tags[0]}" -t "${tags[1]}" deploy/container
else
  tags=("$repo:$commit" "$repo:latest")
  # The image this one replaces, whose recent dashboard assets the new image keeps serving (the Dockerfile's
  # PREVIOUS_IMAGE): the local `latest` when this machine has it, else none, rather than the published image the
  # Dockerfile defaults to. BUILD_ARGS="--build-arg PREVIOUS_IMAGE=<image>" names another.
  previous=(--build-arg "PREVIOUS_IMAGE=no-previous-image")
  if "$engine" image inspect "$repo:latest" >/dev/null 2>&1; then previous=(--build-arg "PREVIOUS_IMAGE=$repo:latest"); fi
  echo "building ${tags[0]} with $engine"
  # shellcheck disable=SC2086
  "$engine" build -f deploy/container/Dockerfile --build-arg "SOURCE_COMMIT=$(git rev-parse HEAD)" \
    "${previous[@]}" ${BUILD_ARGS:-} -t "${tags[0]}" -t "${tags[1]}" .
fi

if [ "$push" = 1 ]; then
  "$engine" push "${tags[0]}"
  "$engine" push "${tags[1]}"
  echo "pushed ${tags[0]} and ${tags[1]}"
else
  echo "built ${tags[0]} and ${tags[1]} (not pushed)"
fi
