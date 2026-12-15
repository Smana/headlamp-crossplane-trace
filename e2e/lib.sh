# shellcheck shell=bash
#
# Shared settings and helpers for the e2e scripts. Source it; do not run it.
#
#   source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
#
# Every setting can be overridden with an environment variable of the same
# name, so the scripts can run twice on one machine or from a CI job without
# editing them.

# The kind cluster the scripts create, reuse and delete.
E2E_CLUSTER_NAME="${E2E_CLUSTER_NAME:-headlamp-crossplane-trace-e2e}"

# Where the kubeconfig, the Headlamp copy of it and the unpacked plugin live.
# It holds cluster-admin credentials for the throwaway cluster, so it is
# created with mode 0700 and never printed.
E2E_STATE_DIR="${E2E_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/headlamp-crossplane-trace-e2e}"
E2E_KUBECONFIG="$E2E_STATE_DIR/kubeconfig"
E2E_HEADLAMP_KUBECONFIG="$E2E_STATE_DIR/headlamp-kubeconfig"

# The plugins directory Headlamp is given, and the one plugin in it.
# Headlamp reads <plugins>/<plugin folder>/package.json and main.js.
E2E_PLUGINS_DIR="${E2E_PLUGINS_DIR:-$E2E_STATE_DIR/plugins}"
E2E_PLUGIN_NAME="headlamp-crossplane-trace"
E2E_PLUGIN_DIR="$E2E_PLUGINS_DIR/$E2E_PLUGIN_NAME"

# The Headlamp container and where it is reachable from the host.
E2E_HEADLAMP_CONTAINER="${E2E_HEADLAMP_CONTAINER:-headlamp-crossplane-trace-e2e}"
E2E_HEADLAMP_PORT="${E2E_HEADLAMP_PORT:-4466}"
E2E_HEADLAMP_IMAGE="${E2E_HEADLAMP_IMAGE:-ghcr.io/headlamp-k8s/headlamp}"
# The container's plugins directory, as the official image defines it.
E2E_HEADLAMP_CONTAINER_PLUGINS_DIR="/headlamp/plugins"

# The Crossplane chart and version the cluster gets.
E2E_CROSSPLANE_REPO="${E2E_CROSSPLANE_REPO:-crossplane-stable}"
E2E_CROSSPLANE_REPO_URL="${E2E_CROSSPLANE_REPO_URL:-https://charts.crossplane.io/stable}"
E2E_CROSSPLANE_RELEASE="${E2E_CROSSPLANE_RELEASE:-crossplane}"
E2E_CROSSPLANE_NAMESPACE="${E2E_CROSSPLANE_NAMESPACE:-crossplane-system}"
E2E_CROSSPLANE_VERSION="${E2E_CROSSPLANE_VERSION:-2.5.0}"

# The manifests directory, and the names composites.yaml fixes: the namespace
# the two `App` composites live in and the namespace the `ClusterApp`
# composite creates. setup.sh waits for these objects, so the manifest and
# these two names change together.
E2E_MANIFESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/manifests" && pwd)"
E2E_NAMESPACE="crossplane-e2e"
E2E_MISSING_REF_NAMESPACE="crossplane-e2e-missing"

log() {
  printf '[e2e] %s\n' "$*"
}

warn() {
  printf '[e2e] warning: %s\n' "$*" >&2
}

die() {
  printf '[e2e] error: %s\n' "$*" >&2
  exit 1
}

# Dies with the names of the missing commands when any is absent.
need_cmd() {
  local missing=()
  local cmd
  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      missing+=("$cmd")
    fi
  done
  if ((${#missing[@]} > 0)); then
    die "missing command(s): ${missing[*]}. Install them and run again."
  fi
}

# Dies when the Docker daemon is not reachable, without trying to start it.
need_docker() {
  need_cmd docker
  if ! docker info >/dev/null 2>&1; then
    die "the Docker daemon is not reachable. Start Docker and run again; the e2e scripts never start it."
  fi
}
