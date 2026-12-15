#!/usr/bin/env bash
# Builds and packages the plugin, unpacks the tarball the way Headlamp expects
# it, and starts the official Headlamp container against the kind cluster that
# setup.sh created.
#
#   e2e/headlamp.sh [0.45.0|0.46.0]
#
# The version defaults to 0.46.0. Headlamp listens on http://127.0.0.1:4466
# (E2E_HEADLAMP_PORT) until e2e/teardown.sh stops the container.
#
# Needs: docker, curl, and npm with the repository's dependencies installed.
# No credential is passed on a command line: the kubeconfig goes in through a
# read-only bind mount.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'EOF'
Usage: e2e/headlamp.sh [0.45.0|0.46.0]

Starts Headlamp against the kind cluster from e2e/setup.sh with the packaged
plugin in its plugins directory. The version defaults to 0.46.0.

Environment: E2E_HEADLAMP_PORT, E2E_HEADLAMP_CONTAINER, E2E_PLUGINS_DIR,
E2E_STATE_DIR (see e2e/lib.sh).
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

headlamp_version="${1:-0.46.0}"
case "$headlamp_version" in
  0.45.0 | 0.46.0) ;;
  *)
    usage >&2
    die "unsupported Headlamp version '$headlamp_version'; use 0.45.0 or 0.46.0."
    ;;
esac
headlamp_image="$E2E_HEADLAMP_IMAGE:v$headlamp_version"

need_cmd docker curl npm kind
need_docker

[[ -f "$E2E_KUBECONFIG" ]] || die "$E2E_KUBECONFIG does not exist; run e2e/setup.sh first."

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -d "$repo_root/node_modules" ]] || die "$repo_root/node_modules is missing; run 'npm ci' first."

# The node container's docker network, which Headlamp joins to reach the API
# server at the address of the internal kubeconfig below.
node_container="$E2E_CLUSTER_NAME-control-plane"
docker inspect "$node_container" >/dev/null 2>&1 ||
  die "the kind node container $node_container does not exist; run e2e/setup.sh first."
cluster_network="$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$node_container")"
[[ -n "$cluster_network" ]] || die "could not read the docker network of $node_container."

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/headlamp-crossplane-trace-e2e.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT

# 1. Build the bundle and the tarball into a temporary directory: the package
#    command refuses to overwrite an existing tarball, and nothing under the
#    repository should be left behind. The tarball holds one folder, named
#    after the repository directory, with main.js and package.json in it.
log "building and packaging the plugin"
(cd "$repo_root" && npm run build && npm run package -- . "$work_dir")
shopt -s nullglob
tarballs=("$work_dir"/*.tar.gz)
shopt -u nullglob
((${#tarballs[@]} == 1)) || die "expected one plugin tarball in $work_dir, found ${#tarballs[@]}."

# 2. Unpack the tarball so that main.js and package.json sit directly in
#    <plugins>/headlamp-crossplane-trace/, not in a dist/ folder or a folder
#    named after the checkout.
extract_dir="$work_dir/extracted"
mkdir -p "$extract_dir"
tar -xzf "${tarballs[0]}" -C "$extract_dir"
shopt -s nullglob
top_level_dirs=("$extract_dir"/*/)
shopt -u nullglob
((${#top_level_dirs[@]} == 1)) || die "expected one folder in the tarball, found ${#top_level_dirs[@]}."
tarball_plugin_dir="${top_level_dirs[0]}"
[[ -f "$tarball_plugin_dir/main.js" && -f "$tarball_plugin_dir/package.json" ]] ||
  die "the tarball has no main.js and package.json at its top level."

rm -rf "$E2E_PLUGIN_DIR"
mkdir -p "$E2E_PLUGIN_DIR"
cp "$tarball_plugin_dir/main.js" "$tarball_plugin_dir/package.json" "$E2E_PLUGIN_DIR/"
log "plugin unpacked to $E2E_PLUGIN_DIR"

# 3. The kubeconfig for the container. kind's host kubeconfig points at
#    127.0.0.1, which inside a container is the container itself; the
#    internal kubeconfig points at the node's address, which the container
#    reaches on the cluster's docker network. The copy is readable by the
#    container's unprivileged user and lives in the state directory, which
#    only the current user can enter.
kind get kubeconfig --internal --name "$E2E_CLUSTER_NAME" >"$E2E_HEADLAMP_KUBECONFIG"
chmod 644 "$E2E_HEADLAMP_KUBECONFIG"

# 4. Start Headlamp with the kubeconfig and the plugin folder mounted
#    read-only. It is published on loopback only.
log "starting $headlamp_image as $E2E_HEADLAMP_CONTAINER"
docker rm --force "$E2E_HEADLAMP_CONTAINER" >/dev/null 2>&1 || true
docker run --detach \
  --name "$E2E_HEADLAMP_CONTAINER" \
  --network "$cluster_network" \
  --publish "127.0.0.1:$E2E_HEADLAMP_PORT:4466" \
  --env "HEADLAMP_PLUGINS_DIR=$E2E_HEADLAMP_CONTAINER_PLUGINS_DIR" \
  --env "KUBECONFIG=/home/headlamp/.kube/config" \
  --volume "$E2E_HEADLAMP_KUBECONFIG:/home/headlamp/.kube/config:ro" \
  --volume "$E2E_PLUGIN_DIR:$E2E_HEADLAMP_CONTAINER_PLUGINS_DIR/$E2E_PLUGIN_NAME:ro" \
  "$headlamp_image" >/dev/null

# 5. Wait until Headlamp answers 200 on / or /plugins.
headlamp_url="http://127.0.0.1:$E2E_HEADLAMP_PORT"
log "waiting for $headlamp_url/ to respond 200"
status=""
for _ in $(seq 1 60); do
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' "$headlamp_url/" || true)"
  if [[ "$status" == "200" ]]; then
    break
  fi
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' "$headlamp_url/plugins" || true)"
  if [[ "$status" == "200" ]]; then
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$E2E_HEADLAMP_CONTAINER")" != "true" ]]; then
    docker logs "$E2E_HEADLAMP_CONTAINER" >&2 || true
    die "the Headlamp container exited before it answered."
  fi
  sleep 2
done
if [[ "${status:-}" != "200" ]]; then
  docker logs "$E2E_HEADLAMP_CONTAINER" >&2 || true
  die "Headlamp did not respond 200 on / or /plugins within two minutes."
fi

# What Headlamp found in its plugins directory: the plugin should be listed.
log "GET /plugins: $(curl --silent "$headlamp_url/plugins" || true)"
log "Headlamp $headlamp_version is up on $headlamp_url (container $E2E_HEADLAMP_CONTAINER, logs: docker logs -f $E2E_HEADLAMP_CONTAINER)"
