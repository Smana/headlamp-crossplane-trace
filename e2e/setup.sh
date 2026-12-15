#!/usr/bin/env bash
# Creates the kind cluster with Crossplane v2.5.0 and the three composite
# resources the e2e environment needs, or brings an existing one up to date.
#
# Needs: docker, kind, kubectl and helm. Nothing is passed on a command line
# except names and versions: the only credentials are the kubeconfig files in
# the state directory, which is created with mode 0700.
set -euo pipefail

# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

need_cmd kind kubectl helm
need_docker

umask 077
mkdir -p "$E2E_STATE_DIR"
chmod 700 "$E2E_STATE_DIR"

# 1. The cluster: reuse the one with our name, create it otherwise.
if kind get clusters | grep -qx "$E2E_CLUSTER_NAME"; then
  log "reusing kind cluster $E2E_CLUSTER_NAME"
else
  log "creating kind cluster $E2E_CLUSTER_NAME"
  kind create cluster --name "$E2E_CLUSTER_NAME" --wait 120s
fi

# kind's kubeconfig points at 127.0.0.1, which is right for kubectl and helm
# on the host; headlamp.sh writes its own copy for the container.
kind get kubeconfig --name "$E2E_CLUSTER_NAME" >"$E2E_KUBECONFIG"
chmod 600 "$E2E_KUBECONFIG"
export KUBECONFIG="$E2E_KUBECONFIG"

log "waiting for the node to be Ready"
kubectl wait --for=condition=Ready nodes --all --timeout=300s

# 2. Crossplane v2.5.0 from the stable Helm chart.
log "installing Crossplane $E2E_CROSSPLANE_VERSION"
helm repo add "$E2E_CROSSPLANE_REPO" "$E2E_CROSSPLANE_REPO_URL" --force-update >/dev/null
helm repo update "$E2E_CROSSPLANE_REPO" >/dev/null
helm upgrade --install "$E2E_CROSSPLANE_RELEASE" "$E2E_CROSSPLANE_REPO/crossplane" \
  --namespace "$E2E_CROSSPLANE_NAMESPACE" --create-namespace \
  --version "$E2E_CROSSPLANE_VERSION" --wait --timeout 10m

# 3. The composition functions, in the namespace Crossplane runs in, which is
#    where compositions look them up. Pulling the packages takes a few
#    minutes the first time.
log "installing the composition functions"
kubectl apply --namespace "$E2E_CROSSPLANE_NAMESPACE" -f "$E2E_MANIFESTS_DIR/functions.yaml"
kubectl wait --for=condition=Healthy functions.pkg.crossplane.io --all \
  --namespace "$E2E_CROSSPLANE_NAMESPACE" --timeout=10m

# 4. The definitions and compositions, then the composites once the API
#    server serves both kinds.
log "applying the composite resource definitions and compositions"
kubectl apply -f "$E2E_MANIFESTS_DIR/xrds.yaml"
kubectl wait --for=condition=Established xrds.apiextensions.crossplane.io --all --timeout=180s
kubectl apply -f "$E2E_MANIFESTS_DIR/compositions.yaml"

log "creating the composite resources"
kubectl apply -f "$E2E_MANIFESTS_DIR/composites.yaml"

# 5. Wait for each scenario to be in place. The healthy composite becomes
#    Ready through function-auto-ready; the failing one is Synced once its
#    Deployment exists and the Deployment reports Available=False when its
#    image cannot be pulled; the missing-ref composite is Ready once its
#    Namespace and ConfigMap exist.
log "waiting for app-healthy to be Ready"
kubectl --namespace "$E2E_NAMESPACE" wait --for=condition=Ready \
  "apps.trace.example.io/app-healthy" --timeout=10m

log "waiting for app-failing to be composed and its Deployment to be unavailable"
kubectl --namespace "$E2E_NAMESPACE" wait --for=condition=Synced \
  "apps.trace.example.io/app-failing" --timeout=10m
# The Deployment exists once the composite is Synced; its Available condition
# turns False as soon as the replicas cannot become available.
kubectl --namespace "$E2E_NAMESPACE" wait --for=condition=Available=False \
  "deployments.apps" --selector "crossplane.io/composite=app-failing" --timeout=10m

# A previous run left the missing-ref composite paused (step 6); unpause it
# so that Crossplane re-creates the ConfigMap this run then deletes again.
kubectl annotate "clusterapps.trace.example.io/clusterapp-missing-ref" "crossplane.io/paused-" >/dev/null 2>&1 || true
log "waiting for clusterapp-missing-ref to be Ready and its ConfigMap to exist"
kubectl wait --for=condition=Ready "clusterapps.trace.example.io/clusterapp-missing-ref" --timeout=10m
kubectl --namespace "$E2E_MISSING_REF_NAMESPACE" wait --for=jsonpath='{.metadata.uid}' \
  "configmaps/clusterapp-missing-ref" --timeout=5m

# 6. Turn the third composite into the missing-ref case: delete its ConfigMap
#    after composition. The composite is paused first, because Crossplane
#    would otherwise re-create the ConfigMap on its next reconcile, seconds
#    after the deletion; the pause keeps the reference dangling until
#    teardown.
log "pausing clusterapp-missing-ref and deleting its ConfigMap"
kubectl annotate "clusterapps.trace.example.io/clusterapp-missing-ref" \
  "crossplane.io/paused=true" --overwrite
kubectl --namespace "$E2E_MISSING_REF_NAMESPACE" delete "configmaps/clusterapp-missing-ref" --wait=true

log "the environment is ready:"
log "  healthy:     App $E2E_NAMESPACE/app-healthy"
log "  failing:     App $E2E_NAMESPACE/app-failing"
log "  missing ref: ClusterApp clusterapp-missing-ref (its ConfigMap $E2E_MISSING_REF_NAMESPACE/clusterapp-missing-ref is deleted)"
log "run e2e/headlamp.sh [0.45.0|0.46.0] to start Headlamp on http://127.0.0.1:$E2E_HEADLAMP_PORT"
