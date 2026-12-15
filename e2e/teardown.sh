#!/usr/bin/env bash
# Stops the Headlamp container that e2e/headlamp.sh started and deletes the
# kind cluster that e2e/setup.sh created, together with the files in the
# state directory. Either half is skipped, with a note, when its tool is not
# installed; both are safe to run when there is nothing to remove.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if command -v docker >/dev/null 2>&1; then
  if docker inspect "$E2E_HEADLAMP_CONTAINER" >/dev/null 2>&1; then
    log "stopping the Headlamp container $E2E_HEADLAMP_CONTAINER"
    docker rm --force "$E2E_HEADLAMP_CONTAINER" >/dev/null
  else
    log "no Headlamp container named $E2E_HEADLAMP_CONTAINER to stop"
  fi
else
  warn "docker is not installed; the Headlamp container $E2E_HEADLAMP_CONTAINER was not stopped"
fi

if command -v kind >/dev/null 2>&1; then
  if kind get clusters | grep -qx "$E2E_CLUSTER_NAME"; then
    log "deleting the kind cluster $E2E_CLUSTER_NAME"
    kind delete cluster --name "$E2E_CLUSTER_NAME"
  else
    log "no kind cluster named $E2E_CLUSTER_NAME to delete"
  fi
else
  warn "kind is not installed; the cluster $E2E_CLUSTER_NAME was not deleted"
fi

rm -rf "$E2E_PLUGINS_DIR"
rm -f "$E2E_KUBECONFIG" "$E2E_HEADLAMP_KUBECONFIG"
log "removed the plugin folder and the kubeconfig copies under $E2E_STATE_DIR"
