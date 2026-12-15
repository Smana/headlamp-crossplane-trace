# e2e environment

Scripts that stand up what the plugin is run against end to end: a `kind`
cluster with Crossplane v2.5.0 and three composite resources, and the official
Headlamp container, version `0.45.0` or `0.46.0`, with the packaged plugin in
its plugins directory. They only set up the environment; Playwright specs and
the CI workflow that drives them come separately.

## Prerequisites

- Docker, running. The scripts never start it.
- `kind`, `kubectl`, `helm` and `curl` on the `PATH`.
- Node.js 24 and `npm ci` run once in the repository: `headlamp.sh` builds and
  packages the plugin with `npm run build` and `npm run package`.
- Internet access from the host (the Helm chart and the `kind` node image) and
  from the cluster (Crossplane pulls the two composition functions, and the
  healthy composite pulls `registry.k8s.io/pause:3.10`).

## Run

```sh
e2e/setup.sh           # kind cluster, Crossplane v2.5.0, functions, XRDs, composites
e2e/headlamp.sh 0.46.0 # or 0.45.0; the version defaults to 0.46.0
# Headlamp is on http://127.0.0.1:4466; open the "Crossplane" sidebar entry.
e2e/teardown.sh        # stops Headlamp and deletes the cluster
```

`setup.sh` is idempotent: run on an existing cluster it upgrades Crossplane to
the pinned version, re-applies the manifests and waits again for the three
composites.

## What the cluster holds

| Composite | Kind | Scenario |
| --- | --- | --- |
| `crossplane-e2e/app-healthy` | `App` (Namespaced XRD) | A Deployment, a Service and a ConfigMap, all Ready, so the composite is Ready. |
| `crossplane-e2e/app-failing` | `App` (Namespaced XRD) | The same resources, but the Deployment's image is `does-not-exist.invalid/bad:v0`: it reports `Available=False` and the composite stays `Ready=False`. |
| `clusterapp-missing-ref` | `ClusterApp` (Cluster XRD) | A Namespace and a ConfigMap in it. `setup.sh` deletes the ConfigMap once it exists, so `spec.crossplane.resourceRefs` keeps a reference the API server answers 404 for. |

The manifests are in `manifests/`:

- `functions.yaml`: `function-patch-and-transform` and `function-auto-ready`.
- `xrds.yaml`: the two composite resource definitions, `apiextensions.crossplane.io/v2`.
- `compositions.yaml`: one composition per scenario, as a function pipeline.
- `composites.yaml`: the namespace and the three composites.

Two details are worth knowing when a scenario looks different from its
description:

- Core resources such as a Deployment carry no `Ready` condition, so
  `function-auto-ready` is the last step of the compositions that are meant
  to become Ready. The failing composition leaves it out; otherwise the
  Deployment would be marked Ready whatever its availability.
- Crossplane re-creates a deleted composed resource on its next reconcile.
  `setup.sh` pauses `clusterapp-missing-ref` (`crossplane.io/paused: "true"`)
  before deleting its ConfigMap, which keeps the reference missing. Re-running
  `setup.sh` unpauses the composite, waits for the ConfigMap to come back and
  deletes it again.

## What `headlamp.sh` does

1. Builds `dist/main.js` and runs `npm run package` into a temporary folder.
2. Unpacks the tarball into `<plugins>/headlamp-crossplane-trace/`, so that
   `main.js` and `package.json` sit directly in that folder, not under `dist/`
   or under a folder named after the checkout.
3. Writes a copy of the cluster's kubeconfig for the container: `kind get
   kubeconfig --internal`, which names the node's address instead of
   `127.0.0.1`, and runs the container on the cluster's Docker network.
4. Starts `ghcr.io/headlamp-k8s/headlamp:v<version>` with the kubeconfig and
   the plugin folder mounted read-only, published on `127.0.0.1:4466` only,
   and waits until `/` or `/plugins` answers 200. It then prints the answer
   of `/plugins`, which lists the plugin Headlamp found.

The container keeps running until `teardown.sh` stops it; its logs are at
`docker logs -f headlamp-crossplane-trace-e2e`.

## Settings

Every setting is an environment variable, read by `lib.sh`:

| Variable | Default |
| --- | --- |
| `E2E_HEADLAMP_PORT` | `4466` |
| `E2E_HEADLAMP_CONTAINER` | `headlamp-crossplane-trace-e2e` |
| `E2E_HEADLAMP_IMAGE` | `ghcr.io/headlamp-k8s/headlamp` (the `v<version>` tag is appended) |
| `E2E_CLUSTER_NAME` | `headlamp-crossplane-trace-e2e` |
| `E2E_CROSSPLANE_VERSION` | `2.5.0` (the chart version in `crossplane-stable/crossplane`) |
| `E2E_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/headlamp-crossplane-trace-e2e` |
| `E2E_PLUGINS_DIR` | `$E2E_STATE_DIR/plugins` |

The state directory holds the kubeconfig of the cluster, which is the admin
credential of a throwaway cluster; it is created with mode `0700` and its
files are removed by `teardown.sh`. The scripts pass no credential on a
command line.
