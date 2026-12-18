import { createElement, useEffect, useState, type ReactNode } from 'react';
import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { Glance, IconDefinition } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graphViewSlice';
import type { MapSource } from '../headlamp-ext.d';
import { hasRegisterKindIcon, hasRegisterKubeObjectGlance, hasRegisterMapSource, type HeadlampRegistry } from '../headlamp/capabilities';
import { buildTrace, nodeId } from '../trace/build';
import { rollup, type NodeStatus, type RolledUpNode } from '../trace/rollup';
import type { K8sObject } from '../trace/types';
import {
  currentCluster,
  headlampClusterReader,
  SIDEBAR_ICON_DATA,
  type HeadlampK8s,
  type HeadlampKubeObjectClass,
  type HeadlampApiProxy,
  type HeadlampPluginLib,
} from '../xr/headlamp';
import { XRD_GROUP, XRD_KIND, loadSnapshot, type ClusterSnapshot } from '../xr/loader';
import { buildMapGraph, type CrossplaneMapNode } from '../map/source';
import {
  apiGroupVersion,
  discoveredCrossplaneKinds,
  filterFailingPaths,
  nodeData,
  registerKindIcons,
  rootCauseSummary,
  statusEdges,
  type CrossplaneGraphNodeData,
} from './map-helpers';

export { apiGroupVersion, type CrossplaneGraphNodeData, type CrossplaneGraphEdgeData } from './map-helpers';

/**
 * The map source Headlamp's map draws: `{ id, label, icon, useData }`, the
 * shape of the SDK's `GraphSource` that `GraphSources.tsx` loads.
 *
 * `src/map/source.ts` keeps the v0.1 source, `{ name, load }`, which Headlamp
 * skips silently, and the pure `buildMapGraph` that `src/map/overview.tsx` and
 * the stories read. This module reuses `buildMapGraph` for the nodes and the
 * edges, and adds what Headlamp's map needs of a node: its `kubeObject`, the
 * cluster object as the API returned it, so that clicking the node opens
 * Headlamp's resource drawer, and a `status` for the map's badge, from the
 * rolled-up status of `src/trace/rollup.ts`.
 */

/** The SDK's registry module: the `registerMapSource` the source is registered through. */
type RegistryModule = typeof import('@kinvolk/headlamp-plugin/lib/plugin/registry');

/**
 * The status of a map node, for the map's badge: Headlamp's `GraphNodeStatus`
 * mapped from the rolled-up status of `src/trace/rollup.ts`. Headlamp's own
 * sources derive theirs from the object's replicas or phase, which says
 * nothing about a Crossplane resource, so the node states it instead.
 */
export function graphNodeStatus(status: NodeStatus): GraphNodeStatus {
  if (status === 'ready') {
    return 'success';
  }
  return status === 'unknown' ? 'warning' : 'error';
}

/** What the source's `useData` resolves to once loaded. */
export interface CrossplaneMapGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const EMPTY_GRAPH: CrossplaneMapGraph = { nodes: [], edges: [] };

/**
 * How the graph wraps a cluster object as Headlamp's map reads it in
 * `GraphNode.kubeObject`. Resolves to `undefined` for a node that gets none:
 * `headlampKubeObjectWrapper` does so in a Headlamp that cannot build one.
 */
export type KubeObjectWrapper = (object: K8sObject) => GraphNode['kubeObject'] | undefined;

/** A node without a `kubeObject`: what a graph built without a wrapper draws. */
const NO_KUBE_OBJECT: KubeObjectWrapper = () => undefined;

/**
 * The graph of a loader snapshot, in Headlamp's `GraphNode` and `GraphEdge`.
 *
 * The nodes and the edges are those of `buildMapGraph`; each node additionally
 * carries its `kubeObject`, the object of the snapshot the node was traced
 * from, wrapped by `wrapKubeObject` as a real Headlamp `KubeObject`
 * (`headlampKubeObjectWrapper`, which the map source passes), and its
 * status. A reference whose object is absent, missing or not readable, is a
 * node without a `kubeObject`, as it has none to open. Without a wrapper no
 * node carries one: the graph stays testable without Headlamp.
 *
 * The edges each carry, in `data`, the worst status of the two nodes they
 * connect and the stroke to draw them with (`statusEdges`), so a failing,
 * missing or not readable path is drawn in its error colour and a healthy one
 * stays calm.
 *
 * Pure: the snapshot is not mutated.
 */
export function crossplaneMapGraph(snapshot: ClusterSnapshot, wrapKubeObject: KubeObjectWrapper = NO_KUBE_OBJECT): CrossplaneMapGraph {
  const rollups = snapshot.composites.map((composite) =>
    rollup(buildTrace(composite, snapshot.objects, snapshot.events, snapshot.unreadableIds))
  );
  const { nodes, edges } = buildMapGraph(rollups);
  const objects = new Map(
    snapshot.objects.map((object) => [nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name), object])
  );
  // The first tree to reach a node describes it, as in `buildMapGraph`.
  const rolledUp = new Map<string, RolledUpNode>();
  for (const { root } of rollups) {
    collectRolledUp(root, rolledUp);
  }
  const graphNodes = nodes.map((node) => graphNode(node, objects.get(node.id), rolledUp.get(node.id), wrapKubeObject));
  return { nodes: graphNodes, edges: statusEdges(graphNodes, edges) };
}

/** Collects `node` and its descendants by id, keeping the first of an id. */
function collectRolledUp(node: RolledUpNode, into: Map<string, RolledUpNode>): void {
  if (into.has(node.id)) {
    return;
  }
  into.set(node.id, node);
  for (const child of node.children) {
    collectRolledUp(child, into);
  }
}

/**
 * One traced object as Headlamp's map draws it. `rolledUp` is the node of the
 * rollup `buildMapGraph` took this node from; it is always found, since both
 * read the same trees. The node carries a `kubeObject` only when it has an
 * object and `wrapKubeObject` builds one for it.
 */
function graphNode(
  node: CrossplaneMapNode,
  object: K8sObject | undefined,
  rolledUp: RolledUpNode | undefined,
  wrapKubeObject: KubeObjectWrapper
): GraphNode {
  if (!rolledUp) {
    throw new Error(`No rolled-up node for ${node.id}`);
  }
  const data: CrossplaneGraphNodeData = {
    ...node,
    nodeStatus: rolledUp.nodeStatus,
    stale: rolledUp.stale,
    ...(rolledUp.rootCause === undefined ? {} : { rootCause: rolledUp.rootCause }),
  };
  const kubeObject = object ? wrapKubeObject(object) : undefined;
  return {
    id: node.id,
    label: node.name,
    subtitle: node.kind,
    status: graphNodeStatus(node.status),
    ...(kubeObject ? { kubeObject } : {}),
    data,
  };
}

/**
 * The plural of a kind as the API names most of them, for the list and
 * details routes of a custom resource's class: `App` gives `apps`, `Policy`
 * `policies`, `Ingress` `ingresses`. A definition may name another plural;
 * Headlamp's own class of a kind it knows is used instead wherever there is
 * one, and this only shapes the link to the resource's page.
 */
function pluralNameOf(kind: string): string {
  const lower = kind.toLowerCase();
  if (lower.endsWith('y')) {
    return `${lower.slice(0, -1)}ies`;
  }
  return lower.endsWith('s') || lower.endsWith('x') ? `${lower}es` : `${lower}s`;
}

/**
 * Wraps cluster objects as Headlamp's map reads them in `GraphNode.kubeObject`.
 *
 * Headlamp's `GraphView` calls `KubeObject.isClassOf(node.kubeObject)` on
 * every node, which calls `_class()` on it. Only a real Headlamp `KubeObject`
 * has that method: the API's JSON object, which has none, throws
 * `TypeError: ... _class is not a function` and the map does not draw.
 *
 * A kind Headlamp knows, a class of `K8s.ResourceClasses` such as
 * `Deployment`, `Service`, `ConfigMap`, `Pod` or `Secret`, is instantiated
 * from its own class. Any other kind, a Crossplane composite, a composed
 * managed resource or a custom resource of another operator, gets the class
 * `K8s.crd.makeCustomResourceClass` builds from its API group, version and
 * kind, built once per `apiVersion`, kind and scope. `cluster` is the cluster
 * the map is on, which Headlamp's details link of the object needs.
 *
 * A Headlamp whose `K8s` offers neither, or no `K8s` at all, gives `undefined`:
 * the node is drawn without a `kubeObject`, without a details drawer, rather
 * than with an object that crashes the map.
 */
export function headlampKubeObjectWrapper(k8s: Partial<HeadlampK8s> | undefined, cluster?: string): KubeObjectWrapper {
  // Both members are read as the SDK declares them, and checked before use.
  const resourceClasses: HeadlampK8s['ResourceClasses'] | undefined = k8s?.ResourceClasses;
  const makeCustomResourceClass: HeadlampK8s['crd']['makeCustomResourceClass'] | undefined = k8s?.crd?.makeCustomResourceClass;
  /** The class of each custom kind, by `apiVersion|kind|isNamespaced`. */
  const customClasses = new Map<string, HeadlampKubeObjectClass>();
  return (object) => {
    const ResourceClass: HeadlampKubeObjectClass | undefined = resourceClasses?.[object.kind];
    if (typeof ResourceClass === 'function') {
      return new ResourceClass(object, cluster);
    }
    if (typeof makeCustomResourceClass !== 'function') {
      return undefined;
    }
    const { group, version } = apiGroupVersion(object.apiVersion);
    const isNamespaced = Boolean(object.metadata.namespace);
    const key = `${object.apiVersion}|${object.kind}|${isNamespaced}`;
    let CustomClass = customClasses.get(key);
    if (!CustomClass) {
      CustomClass = makeCustomResourceClass({
        apiInfo: [{ group, version }],
        isNamespaced,
        kind: object.kind,
        singularName: object.kind.toLowerCase(),
        pluralName: pluralNameOf(object.kind),
      });
      customClasses.set(key, CustomClass);
    }
    return new CustomClass(object, cluster);
  };
}

/** The source's icon: the CNCF Crossplane logo the sidebar entry shows, drawn from the same bundled paths, so nothing is fetched for it. */
function mapSourceIcon(): ReactNode {
  return createElement('svg', {
    viewBox: `0 0 ${SIDEBAR_ICON_DATA.width} ${SIDEBAR_ICON_DATA.height}`,
    width: '100%',
    height: '100%',
    dangerouslySetInnerHTML: { __html: SIDEBAR_ICON_DATA.body },
  });
}

/** Loads what the map draws, through Headlamp's `ApiProxy`. */
export function loadCrossplaneMapSnapshot(proxy: HeadlampApiProxy): Promise<ClusterSnapshot> {
  return loadSnapshot(headlampClusterReader(proxy));
}

/**
 * The data of a source, as a hook for Headlamp's `GraphSource.useData`:
 * `null` until the cluster has answered, then the graph, cut down to its
 * failing paths when `failingPathsOnly` is set (`filterFailingPaths`). Headlamp's map has
 * no surface for the loader's notices; a kind that could not be listed stays
 * on the map as a not readable node, as in the composite resource list, and a
 * load that fails as a whole gives an empty graph rather than an error.
 *
 * Each node's object is wrapped as a real Headlamp `KubeObject` from the
 * library's `K8s` (`headlampKubeObjectWrapper`), for the cluster the map is
 * on, read when the load resolves: a library without `K8s` leaves the nodes
 * without one.
 */
function useCrossplaneMapGraph(
  load: () => Promise<ClusterSnapshot>,
  lib: Pick<HeadlampPluginLib, 'K8s' | 'Utils'>,
  failingPathsOnly = false
): CrossplaneMapGraph | null {
  const [graph, setGraph] = useState<CrossplaneMapGraph | null>(null);
  useEffect(() => {
    let cancelled = false;
    load().then(
      (snapshot) => {
        if (!cancelled) {
          const full = crossplaneMapGraph(snapshot, headlampKubeObjectWrapper(lib.K8s, currentCluster(lib.Utils)));
          setGraph(failingPathsOnly ? filterFailingPaths(full) : full);
        }
      },
      () => {
        if (!cancelled) {
          setGraph(EMPTY_GRAPH);
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [load, lib, failingPathsOnly]);
  return graph;
}

/**
 * The members of Headlamp's plugin library the map source reads: the API, and
 * what wraps a node's object with a Headlamp class. `registerKindIcon` is read
 * when the library offers it, for the kinds the map discovers.
 */
export type MapSourceLibrary = Pick<HeadlampPluginLib, 'ApiProxy' | 'K8s' | 'Utils'> & Partial<Pick<RegistryModule, 'registerKindIcon'>>;

/** What the source is asked for: the whole graph, or its failing paths alone. */
export interface MapSourceOptions {
  /**
   * Whether the source draws the failing paths only (`filterFailingPaths`):
   * every composite with a failing, missing or not readable node, the way
   * down to it, and nothing of a healthy subtree.
   */
  failingPathsOnly?: boolean;
}

/** The id Headlamp knows the complete source by. */
export const MAP_SOURCE_ID = 'crossplane';

/** The label Headlamp's map lists the complete source under. */
export const MAP_SOURCE_LABEL = 'Crossplane';

/** The id Headlamp knows the failing-paths source by. */
export const FAILING_PATHS_SOURCE_ID = 'crossplane-failing-paths';

/** The label Headlamp's map lists the failing-paths source under. */
export const FAILING_PATHS_SOURCE_LABEL = 'Crossplane (failing paths only)';

/**
 * Creates a map source: `{ id, label, icon, useData }`, the shape Headlamp's
 * map loads. The graph is loaded when the map calls `useData`, and once: the
 * source keeps the same `load` for every call. Each node's object is wrapped
 * as a real Headlamp `KubeObject` from `lib.K8s` (`headlampKubeObjectWrapper`),
 * for the cluster Headlamp is on (`lib.Utils`); a library without `K8s` gives
 * nodes without one, which the map draws without a details drawer.
 *
 * With `failingPathsOnly`, the source draws what `filterFailingPaths` keeps
 * of the graph: Headlamp's map picks what it draws by source, so a second
 * source beside the complete one is how the map focuses on failing paths.
 *
 * When the library offers `registerKindIcon`, the Crossplane icon is given
 * for each composite and managed resource kind the snapshot discovers
 * (`discoveredCrossplaneKinds`), once per kind over the source's lifetime.
 */
export function createCrossplaneMapSource(lib: MapSourceLibrary, options: MapSourceOptions = {}): MapSource {
  const failingPathsOnly = options.failingPathsOnly ?? false;
  const registeredKinds = new Set<string>();
  const registerKindIcon = typeof lib.registerKindIcon === 'function' ? lib.registerKindIcon : undefined;
  const load = (): Promise<ClusterSnapshot> =>
    loadCrossplaneMapSnapshot(lib.ApiProxy).then((snapshot) => {
      if (registerKindIcon) {
        registerKindIcons(registerKindIcon, CROSSPLANE_KIND_ICON, discoveredCrossplaneKinds(snapshot), registeredKinds);
      }
      return snapshot;
    });
  return {
    id: failingPathsOnly ? FAILING_PATHS_SOURCE_ID : MAP_SOURCE_ID,
    label: failingPathsOnly ? FAILING_PATHS_SOURCE_LABEL : MAP_SOURCE_LABEL,
    icon: mapSourceIcon(),
    useData() {
      return useCrossplaneMapGraph(load, lib, failingPathsOnly);
    },
  };
}

/**
 * Registers the map sources with Headlamp's `registerMapSource`, and returns
 * the complete one: it, and the one that draws the failing paths only, an
 * opt-in view listed beside the complete one in the map's choice of source.
 * In the same call the plugin registers the kind icons of the Crossplane
 * kinds (`registerCrossplaneKindIcons`, then the discovered ones as the graph
 * loads) and the glance of its resources (`registerCrossplaneGlance`), each
 * only where the Headlamp offers the function (`hasRegisterKindIcon`,
 * `hasRegisterKubeObjectGlance`).
 *
 * A Headlamp whose library has no `registerMapSource` (checked with
 * `hasRegisterMapSource`, as every registration of this plugin is) or no
 * `ApiProxy.request` registers nothing at all, and `null` is returned: the
 * plugin's pages still work, and nothing throws.
 */
export function registerCrossplaneMapSource(registry: HeadlampRegistry): MapSource | null {
  if (!hasRegisterMapSource(registry)) {
    return null;
  }
  // Narrows the type: `hasRegisterMapSource` has already answered `false` for anything but an object.
  if (typeof registry !== 'object' || registry === null) {
    return null;
  }
  // Every member is read as the SDK declares it, and checked before use.
  const { registerMapSource, ApiProxy, K8s, Utils } = registry as MapSourceLibrary & Pick<RegistryModule, 'registerMapSource'>;
  if (typeof registerMapSource !== 'function' || typeof ApiProxy?.request !== 'function') {
    return null;
  }
  const library: MapSourceLibrary = { ApiProxy, K8s, Utils, registerKindIcon: registerKindIconOf(registry) };
  const source = createCrossplaneMapSource(library);
  registerMapSource(source);
  // The failing-paths view is opt-in: the source is listed beside the complete one, off by default.
  registerMapSource(createCrossplaneMapSource(library, { failingPathsOnly: true }));
  registerCrossplaneKindIcons(registry);
  registerCrossplaneGlance(registry);
  return source;
}

/** The library's `registerKindIcon`, as the SDK declares it, in a Headlamp that offers the function; `undefined` otherwise. */
function registerKindIconOf(registry: HeadlampRegistry): RegistryModule['registerKindIcon'] | undefined {
  if (!hasRegisterKindIcon(registry) || typeof registry !== 'object' || registry === null) {
    return undefined;
  }
  const { registerKindIcon } = registry as Partial<Pick<RegistryModule, 'registerKindIcon'>>;
  return typeof registerKindIcon === 'function' ? registerKindIcon : undefined;
}

/** The library's `registerKubeObjectGlance`, as the SDK declares it, in a Headlamp that offers the function; `undefined` otherwise. */
function registerKubeObjectGlanceOf(registry: HeadlampRegistry): RegistryModule['registerKubeObjectGlance'] | undefined {
  if (!hasRegisterKubeObjectGlance(registry) || typeof registry !== 'object' || registry === null) {
    return undefined;
  }
  const { registerKubeObjectGlance } = registry as Partial<Pick<RegistryModule, 'registerKubeObjectGlance'>>;
  return typeof registerKubeObjectGlance === 'function' ? registerKubeObjectGlance : undefined;
}

/**
 * Registers the icon of the composite resource definition, the one Crossplane
 * kind every installation has, with Headlamp's `registerKindIcon`, gated by
 * `hasRegisterKindIcon`: a Headlamp without the function registers nothing,
 * and nothing throws. The composite and managed resource kinds are the
 * cluster's own; the map source registers them as it discovers them
 * (`createCrossplaneMapSource`). Returns whether an icon was registered.
 */
export function registerCrossplaneKindIcons(registry: HeadlampRegistry): boolean {
  const registerKindIcon = registerKindIconOf(registry);
  if (!registerKindIcon) {
    return false;
  }
  registerKindIcon(XRD_KIND, CROSSPLANE_KIND_ICON, XRD_GROUP);
  return true;
}

/** The id Headlamp knows the glance by. */
export const GLANCE_ID = 'crossplane-trace';

/**
 * Registers the glance of Crossplane resources with Headlamp's
 * `registerKubeObjectGlance`, gated by `hasRegisterKubeObjectGlance`: a
 * Headlamp without the function registers nothing, and nothing throws.
 * Returns the glance, or `null` where none was registered.
 */
export function registerCrossplaneGlance(registry: HeadlampRegistry): Glance | null {
  const registerKubeObjectGlance = registerKubeObjectGlanceOf(registry);
  if (!registerKubeObjectGlance) {
    return null;
  }
  const glance: Glance = { id: GLANCE_ID, component: CrossplaneGlance };
  registerKubeObjectGlance(glance);
  return glance;
}

/** What Headlamp passes a glance: the node it is drawn beside, as the SDK's `Glance['component']` declares it. */
export type GlanceProps = Parameters<Glance['component']>[0];

/** The icon of a Crossplane kind: the CNCF Crossplane logo in the colour of the text around it, the one the sidebar entry and the map source show. */
const CROSSPLANE_KIND_ICON: IconDefinition = { icon: mapSourceIcon() };

/**
 * The glance of a Crossplane node: its `Ready` and `Synced` conditions and
 * the one-line summary of its root cause, beside Headlamp's own glance of
 * the object. A node that is not one of this plugin's, a Headlamp one of
 * another source, answers `null`, as the map asks of a glance that does not
 * apply.
 */
export function CrossplaneGlance({ node }: GlanceProps): ReactNode {
  const data = nodeData(node);
  if (!data) {
    return null;
  }
  return createElement(
    'dl',
    { style: { margin: 0, display: 'grid', gridTemplateColumns: 'auto auto', gap: '2px 8px', fontSize: 13 } },
    condition('Ready', data.ready),
    condition('Synced', data.synced),
    summary(data)
  );
}

/** One condition line: its name, and its status or `none` when the object has no such condition. */
function condition(type: string, value: string | undefined): ReactNode {
  return [
    createElement('dt', { key: `${type}-name`, style: { color: 'inherit', opacity: 0.7 } }, type),
    createElement('dd', { key: `${type}-value`, style: { margin: 0, fontWeight: 600 } }, value ?? 'none'),
  ];
}

/** The root cause line, when the node has one. */
function summary(data: CrossplaneGraphNodeData): ReactNode {
  const text = rootCauseSummary(data);
  if (text === undefined) {
    return null;
  }
  return [
    createElement('dt', { key: 'cause-name', style: { color: 'inherit', opacity: 0.7 } }, 'Root cause'),
    createElement('dd', { key: 'cause-value', style: { margin: 0, fontWeight: 600, whiteSpace: 'normal' } }, text),
  ];
}
