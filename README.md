# headlamp-crossplane-trace

**Trace any Crossplane v2 composite resource in Headlamp — find the deepest failing managed resource in one click.**

[![CI](https://github.com/Smana/headlamp-crossplane-trace/actions/workflows/ci.yaml/badge.svg)](https://github.com/Smana/headlamp-crossplane-trace/actions/workflows/ci.yaml)
[![Artifact Hub](https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/headlamp-crossplane-trace)](https://artifacthub.io/packages/headlamp/headlamp-crossplane-trace/headlamp-crossplane-trace)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Crossplane](https://img.shields.io/badge/Crossplane-v2-55BBDD)](https://docs.crossplane.io/latest/concepts/composition/)
[![Headlamp](https://img.shields.io/badge/Headlamp-plugin-00B9E4)](https://headlamp.dev/)

A composite resource that is not `Ready` is only the top of a tree. Somewhere below it sits the one
resource that broke: a Deployment that cannot pull its image, a `Bucket` whose provider credentials
are rejected, an `HTTPRoute` that was never created. This Headlamp plugin walks that tree for you.
It lists every composite resource in the cluster with the failing ones first, and one click takes
you to a trace that names the deepest failing resource, shows why it fails and keeps the path to it
open.

The plugin is **100% generic**. It ships no knowledge of any platform: it discovers every namespaced
`CompositeResourceDefinition` (XRD) in your cluster at run time and follows whatever
`spec.crossplane.resourceRefs` and `metadata.ownerReferences` tree your compositions produce. The
same bundle works with any Crossplane v2 installation and any composition.

## Demo & Screenshots

![Live demo of headlamp-crossplane-trace v0.2.1 in Headlamp](docs/images/headlamp-v0.2-demo.gif)

> Full-resolution MP4 (10 s, Headlamp v0.45 on GKE): [`docs/media/headlamp-v0.2-demo.mp4`](docs/media/headlamp-v0.2-demo.mp4) (also embedded in the [Built with Maku case study](https://maku.build/docs/use/built-with-maku/)).

### Composite Resource List in Headlamp (dark mode, live Crossplane v2 cluster)

![Composite Resource List in Headlamp dark mode](docs/images/headlamp-xr-list.png)

### Live Trace Page in Headlamp (`App/image-gallery` — 29 nodes, 28 edges)

![Live Trace Page in Headlamp](docs/images/headlamp-trace-live.png)

### Trace Page — Deepest Failing Managed Resource & Warning Events

![Trace Page — Failing Managed Resource](docs/images/trace-failing.png)

### Headlamp Map Source (`Crossplane` registered alongside Flux & Workloads)

![Headlamp Map source selector showing Crossplane](docs/images/map-sources-crossplane.png)

![Crossplane resources rendered live inside Headlamp Map](docs/images/map-topology.png)

## Features

- **Composite resource list** (`/crossplane`), with one row for every composite resource of every
  `Namespaced` and `Cluster`-scoped Crossplane v2 XRD in the cluster (`LegacyCluster` XRDs are
  reported in a notice). Failing, missing, and unreadable resources are listed first; Kind,
  Namespace, and Search filters sync to the URL; rows use real `<a href>` links for middle-click
  and browser history.
- **Nine-state status model & stale-generation marker**. Every node rolls up worst-first across
  nine states (`ready`, `creating`, `reconciling`, `deleting`, `paused`, `failing`, `missing`,
  `not-readable`, `unknown`) and flags objects whose `observedGeneration` lags behind
  `metadata.generation`.
- **Trace page** for one composite resource. A banner names the deepest resource that is not ready
  with its reason and message, provides a one-click **Copy CLI** (`crossplane resource trace ...`)
  button and **Refresh** action, embeds an SVG resource topology diagram, and expands the tree
  along the failing path with native Headlamp resource links and newest-first events.
- **Native Headlamp MUI theme**. Every view and badge uses Headlamp's MUI theme tokens so both
  light and dark modes render natively with zero hardcoded light-only surfaces.
- **Headlamp Map source**. Registers a native `{ id, label, icon, useData }` `Crossplane` source
  in Headlamp's built-in Map, wrapping every object in a real Headlamp `KubeObject`
  (`K8s.ResourceClasses` / `K8s.crd.makeCustomResourceClass`) so clicking any Crossplane node opens
  Headlamp's resource drawer. Every edge carries the worst status of the two nodes it joins, a second
  source, `Crossplane (failing paths only)`, hides the healthy subtrees, Crossplane kinds get the
  Crossplane icon and each node has a glance with its `Ready` and `Synced` conditions and root cause.
- **Plugin settings** (**Settings → Plugins → Crossplane Trace**, on a Headlamp that supports
  plugin settings). *Stuck threshold (minutes)* sets how long a composite resource may stay not
  Ready before it counts as `Stuck` instead of `Progressing` (10 by default, 1 at the least); it
  applies to the list and the trace page as soon as it is saved. *Hide Ready XRs by default* leaves
  Ready composites out of the list until the filter names a status; the list says how many it hides
  and offers **Show Ready**. Without the settings page the defaults apply.
- **RBAC holes are visible, not hidden.** A composed resource the plugin may not list is shown as
  *not readable*, and a reference whose object does not exist as *missing*. Neither is dropped from
  the tree, so a trace never looks healthy because of a missing permission.

The plugin only reads. Everything it does goes through Headlamp's API proxy as `GET` requests, and
it never writes to the cluster.

## How it works

```mermaid
flowchart LR
    subgraph cluster["Crossplane v2 cluster"]
        xrds["CompositeResourceDefinitions"]
        objects["Composite resources,<br/>composed resources,<br/>events"]
    end

    subgraph pure["src/trace/ — pure TypeScript"]
        discover["discoverCompositeKinds"]
        build["buildTrace"]
        rollup["rollup"]
    end

    xrds --> discover
    discover -->|"namespaced kinds to list"| load["Loaders"]
    objects --> load
    load --> build
    build -->|"trace tree"| rollup
    rollup --> list["XR List<br/>failing first"]
    rollup --> page["Trace Page<br/>deepest failing leaf"]
    rollup --> map["Map Source<br/>status graph"]
```

1. The loaders list the cluster's `CompositeResourceDefinition`s from the Crossplane API group,
   `apiextensions.crossplane.io` (`v1`, or `v2` on a cluster that no longer serves `v1`), and
   `discoverCompositeKinds` keeps the namespaced ones, which are the Crossplane v2 composite
   resources.
2. The loaders list the composite resources of those kinds, then every kind the composites reference.
3. `buildTrace` turns the objects into a tree. The children of a node are its
   `spec.crossplane.resourceRefs` and the objects whose `metadata.ownerReferences` point at it.
4. `rollup` gives each node one status, `ready`, `unknown`, `failing`, `missing` or `not-readable`,
   and finds the node furthest from the root that is not ready.
5. The list, the trace page and the map source render that result. None of them holds logic of its
   own.

## Install

You need a Headlamp that loads plugins. Headlamp 0.45 or later is supported, in the desktop app,
in the in-cluster and web builds, and in Docker Desktop.

### From Artifact Hub

The plugin is packaged for [Artifact Hub](https://artifacthub.io) as `headlamp-crossplane-trace`,
with its metadata in `artifacthub-pkg.yml`. Once it is listed there, Headlamp's plugin catalog
shows it: open **Settings → Plugins** in Headlamp, find *Crossplane Trace* in the catalog and
choose **Install**. Headlamp downloads the archive, checks its `headlamp/plugin/archive-checksum`,
and unpacks it into the plugins directory under the plugin's name.

### In-cluster (Helm / Flux)

For in-cluster Headlamp deployments using the official Headlamp Helm chart, unpack the release tarball in an `initContainer` into `/build/plugins`:

```yaml
config:
  pluginsDir: /build/plugins

initContainers:
  - name: crossplane-trace-plugin
    image: curlimages/curl:8.24.0
    command:
      - /bin/sh
      - -c
      - |
        set -eu
        mkdir -p /build/plugins
        curl -fsSL https://github.com/Smana/headlamp-crossplane-trace/releases/download/v0.2.1/headlamp-crossplane-trace-0.2.1.tar.gz | tar -xz -C /build/plugins
    volumeMounts:
      - name: headlamp-plugins
        mountPath: /build/plugins

volumeMounts:
  - name: headlamp-plugins
    mountPath: /build/plugins

volumes:
  - name: headlamp-plugins
    emptyDir: {}
```

### Manually

To install a release tarball, or one you built yourself, into Headlamp's plugins directory:

1. Get the tarball `headlamp-crossplane-trace-<version>.tar.gz`, either from the
   [GitHub Releases](https://github.com/Smana/headlamp-crossplane-trace/releases) of this
   repository, or by building it with the official Headlamp plugin toolchain. You need Node.js 24
   or later and npm for the build:

   ```sh
   npm ci
   npm run build
   npm run package
   ```

   `npm run build` produces `dist/main.js`, the bundle Headlamp loads. `npm run package` packs
   that bundle with the repository's `package.json` into `headlamp-crossplane-trace-<version>.tar.gz`
   and prints its SHA-256. The bundle takes React and Headlamp's library from Headlamp itself, so
   the package installs nothing from npm. `scripts/checksum.sh` builds the tarball and prints the
   same checksum on its own.

2. Check the tarball against the checksum published with the release (`sha256sum` on Linux,
   `shasum -a 256` on macOS):

   ```sh
   sha256sum headlamp-crossplane-trace-<version>.tar.gz
   ```

3. Unpack the tarball into Headlamp's plugins directory, so that the plugin's `main.js` and
   `package.json` sit directly in a folder named `headlamp-crossplane-trace`. Headlamp loads
   `<plugins>/headlamp-crossplane-trace/main.js`; a plugin whose bundle sits one level deeper, in
   `dist/main.js`, is skipped without an error.

   ```sh
   tar -xzf headlamp-crossplane-trace-<version>.tar.gz -C "<plugins directory>"
   ```

   The toolchain names the unpacked folder after the directory the tarball was built in, so when
   that name is not `headlamp-crossplane-trace`, rename the folder. The layout to end up with:

   ```text
   <plugins directory>/headlamp-crossplane-trace/
   ├── package.json       (the plugin's package.json, which Headlamp reads before the bundle)
   └── main.js            (the bundle, which Headlamp loads)
   ```

   Headlamp fetches `main.js` and `package.json` from that folder. The `package.json` declares
   `@kinvolk/headlamp-plugin`, which is how Headlamp tells a compatible plugin from one it should
   disable.

   The plugins directory is `~/.config/Headlamp/plugins` on Linux,
   `~/Library/Application Support/Headlamp/plugins` on macOS and `%APPDATA%\Headlamp\plugins` on
   Windows. To keep the plugin elsewhere, start Headlamp with
   `headlamp --plugins-dir <plugins directory>`.

4. Restart Headlamp with the folder in place and connect it to a cluster that runs Crossplane v2.

   The bundle registers itself while Headlamp loads it. Headlamp evaluates `main.js` as a plain
   browser script, so the sidebar entry, the pages and the map source are registered as soon as
   the script runs, and nothing is registered twice.

Open Headlamp and select **Crossplane** in the sidebar. The plugin registers two pages:

- `/crossplane`, the composite resource list;
- `/crossplane/trace/:group/:version/:kind/:namespace/:name`, the trace of one composite resource.

### Permissions

The plugin shows whatever the user it runs as may read. For a complete trace, that user needs read-only (`get`, `list`, `watch`) access to `CompositeResourceDefinition`s (in `apiextensions.crossplane.io`), the composite and composed kinds the traces visit, and `Event`s. Whatever it may not list is reported on the page as *not readable*, with the error from the API server.

A starter read-only `ClusterRole` manifest is provided in [`docs/rbac.yaml`](docs/rbac.yaml).

### Troubleshooting

The three problems a first install is most likely to run into:

#### The plugin does not appear in the sidebar

Headlamp loads `<plugins directory>/headlamp-crossplane-trace/main.js`. Check that:

- `main.js` and `package.json` sit directly in a folder named `headlamp-crossplane-trace`, as
  laid out under [Manually](#manually). A bundle one level deeper, in `dist/main.js`, is skipped
  without an error. The folder must be in the plugins directory Headlamp was started with:
  `~/.config/Headlamp/plugins` on Linux, `~/Library/Application Support/Headlamp/plugins` on
  macOS, `%APPDATA%\Headlamp\plugins` on Windows, or the directory given to
  `headlamp --plugins-dir`.
- The plugin's `package.json` declares `@kinvolk/headlamp-plugin`. Headlamp reads it before the
  bundle, and uses it to tell a compatible plugin from one it disables.
- Headlamp was restarted after the folder was put in place. The bundle registers the sidebar
  entry while Headlamp evaluates it, which Headlamp does once, when it loads its plugins.
- Headlamp is 0.45 or later.

The sidebar entry is registered with the cluster URL, so it belongs to the sidebar of the
cluster you have selected: open a cluster in Headlamp first, then look for **Crossplane**. To
confirm the plugin loaded, open `/crossplane` under that cluster. The Headlamp backend also
answers `GET /plugins` with the list of plugins it found in its plugins directory, which is what
the scripts in `e2e/` check. On a Headlamp that supports plugin settings, the plugin's own
settings page at **Settings → Plugins → Crossplane Trace** is another sign that it loaded.

#### The trace page is empty or shows a permissions error

The plugin shows whatever the user it runs as may read, and every request goes through Headlamp's
API proxy as that user. When a kind cannot be read, the page says so instead of hiding it:

- The list shows *Could not load composite resources: …*, for example
  `Could not list the composite resource definitions: …` when the user may not list
  `CompositeResourceDefinition`s, and stays empty.
- A trace whose composite resource itself cannot be read shows
  *Could not load the trace of …*, with the error from the API server.
- A composed resource whose kind the user may not read stays in the tree, marked *not readable*,
  rather than being dropped: a 403 shows as `Forbidden` with a message that names the RBAC cause,
  and any other error as `Unknown` with the error text.

The fix is the read-only access of [Permissions](#permissions): `get`, `list` and `watch` on
`CompositeResourceDefinition`s, on the composite and composed kinds the traces visit, and on
`Event`s, bound to the user, group or ServiceAccount that signs in to Headlamp.
[`docs/rbac.yaml`](docs/rbac.yaml) is a starter `ClusterRole` for that. Reload the page, or
choose **Retry** or **Refresh**, after the binding is in place.

#### A composite resource shows no managed resources

The plugin reads Crossplane v2 resources. The children of a composite come from two places:
each entry of its `spec.crossplane.resourceRefs` (`apiVersion`, `kind`, `name`, plus `namespace`
for a `Cluster` composite), and the objects whose `metadata.ownerReferences` point at the
composite. To see what the plugin will find, read the references from the resource itself:

```sh
kubectl get <kind>/<name> --namespace <namespace> -o jsonpath='{.spec.crossplane.resourceRefs}'
```

Omit `--namespace` for a `Cluster` composite.

- **The field is empty or absent.** The composite has no composed resources yet, so the page
  shows the composite on its own. Read its `Synced` condition and its events on the page to see
  why composition has not produced any.
- **The references are under `spec.resourceRefs`, or the resource has a `spec.claimRef` or a
  `crossplane.io/claim-name` label.** That is the Crossplane v1 claim flow, which this plugin
  does not trace. A definition with the `LegacyCluster` scope is skipped, and the list names it
  in a notice.
- **The children are marked *not readable*.** The user may not read that kind; see the
  permissions problem above.
- **The references are there, but the trace lists them as *missing*.** The object is not where its
  reference points: in the composite's namespace for a `Namespaced` composite, and in the
  `namespace` of the reference for a `Cluster` one. The composed resource may have been deleted,
  or not created yet.

## Compatibility

| Component | Version | Where it comes from |
| --- | --- | --- |
| Headlamp | 0.45 or later, in the desktop app, the in-cluster and web builds and Docker Desktop | `artifacthub-pkg.yml`: `headlamp/plugin/version-compat: ">=0.45"` and `headlamp/plugin/distro-compat: app,in-cluster,web,docker-desktop` |
| Headlamp, tested end to end | 0.45.0 and 0.46.0, with the packaged plugin in the plugins directory | `.github/workflows/e2e.yaml` (the `headlamp` matrix); `e2e/headlamp.sh` accepts the same two versions |
| Crossplane | v2. The end-to-end suite installs 2.5.0 | `package.json` (`description`: "traces Crossplane v2 composite resources"); `e2e/lib.sh` (`E2E_CROSSPLANE_VERSION=2.5.0`) |
| Crossplane CLI, for the **Copy CLI** button | v2.5. The copied command is `crossplane resource trace`, which the Crossplane 2.5 CLI provides | `src/xr/trace-helpers.ts` |

The plugin reads whatever Crossplane v2 `CompositeResourceDefinition`s the cluster serves, under
`apiextensions.crossplane.io/v1`, or `v2` on a cluster that no longer serves `v1`
(`src/xr/loader.ts`, `XRD_VERSIONS`). The `@kinvolk/headlamp-plugin` version in `package.json`
(`^0.14.0`) is the build toolchain, not the Headlamp version.

## Development

Node.js 24 is pinned in `mise.toml`. Run `mise install` to get that exact version, or use any
Node.js 24 or later.

```sh
npm ci
npm run tsc             # typecheck, no emit
npm run lint            # ESLint, zero warnings allowed
npm run test            # Vitest, including a smoke test over fixtures/*.json
npm run storybook-build # static Storybook in storybook-static/
npm run build           # the Headlamp plugin bundle in dist/main.js
npm run package         # the plugin tarball for Headlamp's plugins directory
```

`npm run storybook` starts Storybook on <http://localhost:6006>. The `healthy`, `failing-managed`
and `missing-ref` fixtures each have a story for the list, the trace page and the map source, so you
can work on the UI without a cluster.

The scripts are the ones `@kinvolk/headlamp-plugin` 0.14 provides; there is no custom Vite or
Vitest config. The bundle is a UMD module that takes React from Headlamp's own plugin library, the
global `pluginLib`, and includes nothing else from this repository. Headlamp evaluates it once as a
plain browser script, and it registers the plugin while it is evaluated. `src/index.bundle.test.ts`
builds the bundle with the toolchain's config and loads it the way Headlamp does.

### Fixtures

`fixtures/` holds eight object sets, each with a `description`, the cluster `objects` and any
`events`. Six describe the same namespaced composite resource, the `App` named `demo-app` in
namespace `demo`:

- `healthy.json`: every composed resource is Ready and Synced.
- `failing-managed.json`: the composed Deployment is not Ready because its image cannot be pulled.
- `missing-ref.json`: the composite references an HTTPRoute that is missing from the object set.
- `diagnose-deletion.json`: the composite and one composed `Bucket` are being deleted; a `Usage`
  holds the Bucket, both still have finalizers and report their deletion policy. It feeds the
  deletion rules of `src/diagnose/`.
- `cluster-xr.json`: a cluster-scoped composite (`ClusterApp`) whose references carry a
  `namespace`, composing resources in two namespaces and one cluster-scoped resource; the
  `ConfigMap` it references in `demo-db` is missing from the object set.
- `diagnose-readiness.json`: composites and a managed resource whose status misleads (a Ready
  composed resource listed as unready, a stale status, an open watch circuit), each next to a
  counterpart that triggers no rule; read by the unit tests only.
- `diagnose-pipeline.json`: the same `App` with no composed resources, pinned to a
  `CompositionRevision` whose pipeline is invalid after one of its steps returned a fatal result; the
  object set also holds a newer revision, an unhealthy `Function` and a `FunctionRevision` that
  awaits activation. Only the diagnosis rules in `src/diagnose/` read it.
- `diagnose-provider.json`: the same composite composing one managed resource, a `Bucket` that
  fails on the provider side (missing `ProviderConfig`, unhealthy `Provider`, definition not
  established, failed external call). Its `ManagedResourceDefinition` and `Provider` are not trace
  nodes: the tests pass them to the diagnosis rules of `src/diagnose/` as related objects.

Both `Namespaced` and `Cluster` composite kinds are traced through `spec.crossplane.resourceRefs`:
a composed resource of a namespaced composite is looked up in the composite's namespace, and one of
a cluster-scoped composite in the `namespace` of its reference. A definition with the
`LegacyCluster` scope is not traced; the list reports it in a notice.

### Project layout

| Path           | Contents                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------- |
| `src/trace/`    | Pure TypeScript: discovery, `buildTrace` and `rollup`. No React, no Headlamp.                |
| `src/xr/`       | The composite resource list, the trace page, and the loaders that read the cluster for them. |
| `src/map/`      | The Headlamp Map source, built from the same traces.                                         |
| `src/index.tsx` | The plugin entrypoint Headlamp calls.                                                        |
| `fixtures/`     | Cluster object sets used by the unit tests and the stories.                                  |
| `.storybook/`   | Storybook configuration and stories.                                                         |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. To report a security
problem, see [SECURITY.md](SECURITY.md). For what changed in each release, see
[CHANGELOG.md](CHANGELOG.md).

## License

[Apache-2.0](LICENSE)

## Credits

Built and maintained with [Maku](https://maku.build). Read the [Built with Maku case study](https://maku.build/docs/use/built-with-maku/) to see how it was built.
