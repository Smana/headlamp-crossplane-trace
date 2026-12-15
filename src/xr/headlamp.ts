import type { ComponentType } from 'react';
import { useParams } from 'react-router-dom';
import type { CRClassArgs } from '@kinvolk/headlamp-plugin/lib/lib/k8s/crd';
import type { KubeObject, KubeObjectClass } from '@kinvolk/headlamp-plugin/lib/lib/k8s/KubeObject';
import type { TraceTarget } from '../data/useTrace';
import type { K8sObject } from '../trace/types';
import { TRACE_ROUTE, traceRoute } from './rows';

/**
 * The few Headlamp plugin APIs this plugin uses, typed structurally.
 *
 * Headlamp's own build hands a plugin its library as the `globalThis.pluginLib`
 * object, the same object the published package's imports resolve to once
 * `@kinvolk/headlamp-plugin` has built the bundle: it maps `react-router-dom`
 * to `pluginLib.ReactRouter`, so `useParams` below is Headlamp's router's.
 * `headlampPluginLib` reads the library when the plugin runs inside Headlamp,
 * and returns `null` anywhere else (Storybook, tests), where nothing is
 * registered.
 */

/** Headlamp's `registerSidebarEntry` argument. */
export interface HeadlampSidebarEntry {
  /** `null` for a top-level entry. */
  parent: string | null;
  /** The name a route refers to in its `sidebar` field. */
  name: string;
  label: string;
  /** In-app path, without the cluster prefix. */
  url: string;
  /** Whether Headlamp adds the current cluster to `url`. */
  useClusterURL?: boolean;
  /** An Iconify icon name, shown beside `label`. Omitted, Headlamp shows the label without an icon. */
  icon?: string;
}

/** The props React Router v5 passes to a route component: `match.params` holds the route's parameters. */
export interface HeadlampRouteProps {
  match?: { params: Record<string, string> };
}

/** Headlamp's `registerRoute` argument. */
export interface HeadlampRoute {
  path: string;
  /** React Router v5 route props are passed to the component. */
  component: ComponentType<HeadlampRouteProps>;
  exact?: boolean;
  /** The `name` of the sidebar entry the route is listed under. */
  sidebar: string | null;
}

/** Headlamp's `ApiProxy`, as far as the plugin uses it. */
export interface HeadlampApiProxy {
  /**
   * `ApiProxy.request(path)`: one authenticated request to the cluster for an
   * API path such as `/apis/apps/v1/deployments`, resolving to the parsed body.
   */
  request(path: string): Promise<unknown>;
}

/** Headlamp's react-router, which the pages use to navigate and to read their route. */
export interface HeadlampRouter {
  useHistory(): { push(path: string): void };
  /**
   * React Router v5's `useParams`: the parameters of the route that rendered
   * the page. Headlamp v0.45 renders a registered route without `props.match`,
   * so the trace page reads them itself as well, beside the `match` its route's
   * component builds with `useTraceRouteMatch`.
   */
  useParams?(): Record<string, string | undefined>;
}

/** Headlamp's `Utils`, as far as the plugin uses it. */
export interface HeadlampUtils {
  /** The cluster of the page Headlamp is on: the `<cluster>` of `/c/<cluster>/`, `undefined` outside a cluster. */
  getCluster?(): string | undefined;
}

/** The icon data `Iconify.addIcon` takes: the SVG's inner markup, and the width and height of its viewBox. */
export interface HeadlampIconifyIconData {
  body: string;
  width: number;
  height: number;
}

/**
 * Headlamp's `Iconify`, as far as the plugin uses it. A Headlamp that does
 * not expose it leaves the field out, or leaves `addIcon` out.
 */
export interface HeadlampIconify {
  /**
   * `Iconify.addIcon(name, data)`: adds an icon to Iconify's storage, under a
   * name such as `prefix:name`, so that `<Icon name>` renders it without a
   * request to the Iconify API. Resolves to whether the icon was added.
   */
  addIcon?(name: string, data: HeadlampIconifyIconData): boolean | void;
}

/**
 * A Headlamp `KubeObject` class as the map source instantiates one: `new Class(json, cluster)`
 * gives the instance Headlamp's map reads in `GraphNode.kubeObject`. Headlamp's map calls
 * `_class()` on it (`KubeObject.isClassOf`), so the instance has to be a real one, not the
 * API's JSON. Every class of `K8s.ResourceClasses`, and every class `K8s.crd.makeCustomResourceClass`
 * returns, is one. The constructor takes what the SDK's own `KubeObjectClass` takes: the
 * cluster object as the API returned it, and the cluster it is on.
 */
export type HeadlampKubeObjectClass = new (...args: ConstructorParameters<KubeObjectClass>) => KubeObject;

/**
 * Headlamp's `K8s` module, as far as the plugin uses it: the classes of the
 * kinds Headlamp knows and the function that builds the class of a custom
 * resource. Both are checked before use: a Headlamp that offers neither
 * leaves the map nodes without a `kubeObject` (`src/integrations/map.ts`).
 */
export interface HeadlampK8s {
  /** `K8s.ResourceClasses`: the class of each built-in kind, by kind (`Deployment`, `Service`, `ConfigMap`, `Pod`, `Secret`, ...). */
  ResourceClasses: Readonly<Record<string, HeadlampKubeObjectClass | undefined>>;
  /** `K8s.crd`: `makeCustomResourceClass` builds the class of a custom resource from its API group, version and kind. */
  crd: { makeCustomResourceClass(args: CRClassArgs): HeadlampKubeObjectClass };
}

/** The members of Headlamp's `pluginLib` the plugin uses. */
export interface HeadlampPluginLib {
  registerSidebarEntry(entry: HeadlampSidebarEntry): void;
  registerRoute(route: HeadlampRoute): void;
  ApiProxy: HeadlampApiProxy;
  ReactRouter?: HeadlampRouter;
  Utils?: HeadlampUtils;
  /** Absent in a Headlamp that does not expose Iconify to plugins. */
  Iconify?: HeadlampIconify;
  /** Headlamp's `K8s`: the map source wraps each node's object with one of its classes. Absent in a Headlamp that does not expose it to plugins. */
  K8s?: HeadlampK8s;
}

/**
 * Checked when `npm run tsc` runs: the SDK's own `K8s.ResourceClasses` and its
 * `crd.makeCustomResourceClass` fit `HeadlampK8s`, so the narrow type above
 * copies nothing from them. `src/integrations/map.test.tsx` asserts both are `true`.
 */
export type SdkK8sFits = typeof import('@kinvolk/headlamp-plugin/lib/lib/k8s') extends HeadlampK8s ? true : never;

/** The sidebar entry the plugin registers. */
export const SIDEBAR_NAME = 'crossplane';

/**
 * The Iconify icon of the `Crossplane` sidebar entry: the CNCF Crossplane
 * logo, which the plugin registers under this name from `SIDEBAR_ICON_DATA`
 * when Headlamp exposes `Iconify.addIcon`. A Headlamp without it gets
 * `FALLBACK_SIDEBAR_ICON`.
 */
export const SIDEBAR_ICON = 'crossplane:logo';

/** The icon of the `Crossplane` sidebar entry in a Headlamp without `Iconify.addIcon`: a sitemap, for composites and their composed resources. */
export const FALLBACK_SIDEBAR_ICON = 'mdi:sitemap-outline';

/**
 * The CNCF Crossplane project's monochrome icon, `crossplane-icon-black.svg`
 * from the `cncf/artwork` repository (Apache-2.0), as Iconify icon data.
 *
 * The paths are the SVG's own, unchanged, on the SVG's 900 by 900 viewBox,
 * wrapped in a group that fills with `currentColor`: the logo takes the
 * sidebar's text colour, so it reads in light and dark themes alike. It is
 * bundled here and registered with `Iconify.addIcon`, so nothing is fetched
 * from the Iconify API for it.
 */
export const SIDEBAR_ICON_DATA: HeadlampIconifyIconData = {
  body:
    '<g fill="currentColor">' +
    '<path d="M471.22288,669.71789V790.45608c0,16.82419-10.9559,30.52608-24.40691,30.52608-13.46492,0-24.40692-13.68794-24.40692-30.52608V669.71789h48.81383M493.58075,647.36H400.03724V790.45608c0,29.21583,20.93612,52.88395,46.76478,52.88395,25.84261,0,46.76477-23.66812,46.76477-52.88395V647.36Z"/>' +
    '<path d="M588.56,154.07853a163.28343,163.28343,0,0,1,25.82871,81.41674c.11153,2.53688.18121,5.12948.18121,7.70818,0,2.53688-.06968,5.17131-.19517,7.8615l-.05572,1.10116.05572,1.10116c.04186.64119.08363,1.26844.12549,1.90961.05573.8642.12549,1.68661.12549,2.17446v87.68922L323.736,635.93012a85.29961,85.29961,0,0,1-40.19959-72.39831V459.102L588.56,154.07853m2.2999-32.04539L262.50273,450.40425V563.5458c0,43.9631,27.01347,81.91853,65.24768,98.10154L635.64534,353.75239V257.36533c0-1.78417-.18122-3.51259-.2788-5.26888.13936-2.955.223-5.91007.223-8.893q0-4.36982-.19517-8.67a185.61592,185.61592,0,0,0-44.53447-112.50037Z"/>' +
    '<path d="M449.04619,56.66c-100.12264,0-181.83209,78.86594-186.3483,177.87349q-.18816,4.3071-.19516,8.67c0,3.192.06967,6.3561.237,9.50629-.06968,1.56115-.237,3.0805-.237,4.65557V450.32058L590.832,121.99132A186.13267,186.13267,0,0,0,449.04619,56.66Z"/>' +
    '<path d="M368.95361,669.99664H529.1805c58.55706,0,106.46484-47.90777,106.46484-106.45088V353.04148L327.26255,661.42427A105.43227,105.43227,0,0,0,368.95361,669.99664Z"/>' +
    '</g>',
  width: 900,
  height: 900,
};

/** The in-app path of the composite resource list. */
export const LIST_PATH = '/crossplane';

/**
 * What the trace route spells in its `:namespace` segment for a `Cluster`
 * composite, which has no namespace.
 *
 * The plugin registers one trace route, `TRACE_ROUTE`, whose `:namespace`
 * segment has to match something: an empty segment (`App//name`) matches
 * nothing and Headlamp answers with its 404 page. `_cluster` is not a valid
 * namespace name, so it can never be the namespace of a `Namespaced`
 * composite; `traceTargetOf` reads it back as no namespace.
 */
export const CLUSTER_SCOPE = '_cluster';

/** The identity of one composite resource as the trace route names it: `namespace` is `''` for a `Cluster` composite. */
export interface TraceRouteTarget {
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
}

/**
 * The trace route of one composite resource: `traceRoute`, with `CLUSTER_SCOPE`
 * in place of the empty namespace of a `Cluster` composite, so the route
 * matches and the page knows the composite is cluster-scoped.
 */
export function traceRouteOf(target: TraceRouteTarget): string {
  return traceRoute({ ...target, namespace: target.namespace === '' ? CLUSTER_SCOPE : target.namespace });
}

/**
 * The composite resource the parameters of the trace route name, as `useTrace`
 * reads it, or `null` when they name none: `group`, `version`, `kind` and
 * `name` are needed, and the group may be empty for a kind served in the core
 * group. A `namespace` that is absent, empty or `CLUSTER_SCOPE` is left out:
 * the composite is cluster-scoped.
 */
export function traceTargetOf(params: Readonly<Record<string, string | undefined>> | undefined): TraceTarget | null {
  const group = params?.group;
  const version = params?.version;
  const kind = params?.kind;
  const namespace = params?.namespace;
  const name = params?.name;
  if (group === undefined || version === undefined || kind === undefined || name === undefined || version === '' || kind === '' || name === '') {
    return null;
  }
  const namespaced = namespace !== undefined && namespace !== '' && namespace !== CLUSTER_SCOPE;
  return {
    apiVersion: group === '' ? version : `${group}/${version}`,
    kind,
    name,
    ...(namespaced ? { namespace } : {}),
  };
}

/**
 * Headlamp's plugin library, read from `globalThis.pluginLib`, or `null` when
 * it is not there or does not offer the registration functions.
 */
export function headlampPluginLib(): HeadlampPluginLib | null {
  const lib = (globalThis as { pluginLib?: Partial<HeadlampPluginLib> }).pluginLib;
  if (
    typeof lib?.registerSidebarEntry !== 'function' ||
    typeof lib.registerRoute !== 'function' ||
    typeof lib.ApiProxy?.request !== 'function'
  ) {
    return null;
  }
  return lib as HeadlampPluginLib;
}

/**
 * Registers the plugin's sidebar entry and routes with Headlamp:
 * the `Crossplane` sidebar entry, the composite resource list at
 * `/crossplane`, and the trace view at `TRACE_ROUTE`.
 *
 * The sidebar entry shows `SIDEBAR_ICON`, which the Crossplane logo is
 * registered as first when Headlamp exposes `Iconify.addIcon`. A Headlamp
 * without it gets `FALLBACK_SIDEBAR_ICON`, which needs no registration.
 */
export function registerPlugin(
  lib: Pick<HeadlampPluginLib, 'registerSidebarEntry' | 'registerRoute' | 'Iconify'>,
  pages: { list: HeadlampRoute['component']; trace: HeadlampRoute['component'] }
): void {
  const icon = sidebarIcon(lib.Iconify);
  lib.registerSidebarEntry({
    parent: null,
    name: SIDEBAR_NAME,
    label: 'Crossplane',
    url: LIST_PATH,
    useClusterURL: true,
    icon,
  });
  lib.registerRoute({ path: LIST_PATH, exact: true, sidebar: SIDEBAR_NAME, component: pages.list });
  lib.registerRoute({ path: TRACE_ROUTE, sidebar: SIDEBAR_NAME, component: pages.trace });
}

/**
 * Registers the Crossplane logo with Headlamp's Iconify and names it as the
 * sidebar icon, or names `FALLBACK_SIDEBAR_ICON` when there is no
 * `addIcon` to register it with.
 */
function sidebarIcon(iconify: HeadlampPluginLib['Iconify']): string {
  if (typeof iconify?.addIcon === 'function') {
    iconify.addIcon(SIDEBAR_ICON, SIDEBAR_ICON_DATA);
    return SIDEBAR_ICON;
  }
  return FALLBACK_SIDEBAR_ICON;
}

/**
 * The cluster of the page the plugin is on. Headlamp keeps each cluster's
 * pages under `/c/<cluster>/`, and a path the plugin navigates to needs that
 * prefix or Headlamp answers with its 404 page. The cluster comes from
 * Headlamp's `Utils.getCluster()`, and, when the library does not offer it,
 * from the page's own path. `undefined` when no cluster is selected.
 */
export function currentCluster(utils: HeadlampUtils | undefined, pathname: string | undefined = pagePath()): string | undefined {
  const fromHeadlamp = utils?.getCluster?.();
  if (fromHeadlamp) {
    return fromHeadlamp;
  }
  return /^\/c\/([^/]+)(?:\/|$)/.exec(pathname ?? '')?.[1];
}

/**
 * An in-app path such as `/crossplane` as the plugin navigates to it inside
 * Headlamp: under `/c/<cluster>` when a cluster is selected, as it is when
 * none is. Registered routes are not prefixed: Headlamp adds the cluster to
 * the routes it matches. Only paths given to the router need it.
 */
export function clusterPath(lib: Pick<HeadlampPluginLib, 'Utils'>, path: string): string {
  const cluster = currentCluster(lib.Utils);
  return cluster === undefined ? path : `/c/${cluster}${path}`;
}

/** The path of the page the plugin is on, in a browser; `undefined` anywhere else, such as a test. */
function pagePath(): string | undefined {
  return typeof window === 'undefined' ? undefined : window.location.pathname;
}

/**
 * The trace route's `match`, as the route's component hands it to the trace
 * page: the parameters React Router's `useParams()` gives the route the
 * component is rendered on, which Headlamp's router decodes. Only the five of
 * `TRACE_ROUTE`, `group`, `version`, `kind`, `namespace` and `name`, are kept,
 * `namespace` being `CLUSTER_SCOPE` for a `Cluster` composite; a route that
 * leaves one out gives `{}`, which the page answers with its request to open
 * a composite resource.
 */
export function useTraceRouteMatch(): NonNullable<HeadlampRouteProps['match']> {
  return { params: traceParamsOf(useParams()) ?? {} };
}

/**
 * The parameters of the trace route, `TRACE_ROUTE`, of the page the plugin is
 * on: `group`, `version`, `kind`, `namespace` and `name`.
 *
 * The first source that names all five is used: what React Router's
 * `useParams()` gave, then the `match` React Router v5 passed to the route
 * component, then the page's path `/crossplane/trace/:group/:version/:kind/:namespace/:name`,
 * with or without its `/c/<cluster>` prefix, whose segments are decoded the
 * way React Router decodes route parameters. `undefined` when none of them
 * names a resource; `traceTargetOf` turns what they name into a target.
 */
export function traceRouteParams(
  hookParams: Readonly<Record<string, string | undefined>> | undefined,
  matchParams: Readonly<Record<string, string | undefined>> | undefined,
  pathname: string | undefined = pagePath()
): Record<string, string> | undefined {
  for (const params of [hookParams, matchParams, paramsOfPath(pathname)]) {
    const named = traceParamsOf(params);
    if (named) {
      return named;
    }
  }
  return undefined;
}

/** The five parameters of the trace route, when `params` names all of them; `undefined` otherwise. */
function traceParamsOf(params: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> | undefined {
  const group = params?.group;
  const version = params?.version;
  const kind = params?.kind;
  const namespace = params?.namespace;
  const name = params?.name;
  return group && version && kind && namespace && name ? { group, version, kind, namespace, name } : undefined;
}

/**
 * The trace route's parameters as spelled in `pathname`, or `undefined` when
 * it is not that route. Each segment is decoded the way React Router decodes
 * a route parameter, since `traceRoute` encodes them.
 */
function paramsOfPath(pathname: string | undefined): Record<string, string> | undefined {
  // The group may be empty, for a composite kind served in the core group.
  const segments = /^\/(?:c\/[^/]+\/)?crossplane\/trace\/([^/]*)\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/?$/.exec(
    pathname ?? ''
  );
  if (!segments) {
    return undefined;
  }
  const [group, version, kind, namespace, name] = segments.slice(1).map(decodeSegment);
  return { group, version, kind, namespace, name };
}

/** One path segment as React Router gives a route parameter; a segment that is not valid percent-encoding is kept as spelled. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Reads objects from the cluster through Headlamp's `ApiProxy.request`.
 * Anything the user is not allowed to list rejects the promise; nothing is
 * dropped silently.
 */
export interface ClusterReader {
  /**
   * Lists every object of one kind, in `namespace` only or across the cluster
   * when `namespace` is `undefined`. Resolves to the objects in the order the
   * API returns them.
   */
  list(group: string, version: string, kind: string, namespace?: string): Promise<K8sObject[]>;
  /**
   * Reads one object, in `namespace` or cluster-wide when `namespace` is
   * `undefined`. Rejects when the object does not exist or may not be read.
   */
  get(group: string, version: string, kind: string, namespace: string | undefined, name: string): Promise<K8sObject>;
}

/** Adapts Headlamp's `ApiProxy` to `ClusterReader`. */
export function headlampClusterReader(proxy: HeadlampApiProxy): ClusterReader {
  /** Plural resource names by `apiVersion`, each resolved by one discovery request. */
  const plurals = new Map<string, Promise<Map<string, string>>>();

  async function pluralOf(group: string, version: string, kind: string): Promise<string> {
    const apiVersion = group === '' ? version : `${group}/${version}`;
    let known = plurals.get(apiVersion);
    if (!known) {
      known = apiResources(proxy, group, version);
      plurals.set(apiVersion, known);
    }
    const plural = (await known).get(kind);
    if (plural === undefined) {
      throw new Error(`The cluster does not serve a listable ${apiVersion} resource for kind ${kind}.`);
    }
    return plural;
  }

  return {
    async list(group, version, kind, namespace) {
      const apiVersion = group === '' ? version : `${group}/${version}`;
      const body = await proxy.request(listPath(await pluralOf(group, version, kind), group, version, namespace));
      // A Kubernetes List puts `apiVersion` and `kind` on its envelope alone, not on each item.
      // Without them no item matches a `spec.crossplane.resourceRefs` entry, so each gets the listed kind's.
      return listItems(body).map((item) => ({ ...item, apiVersion: item.apiVersion || apiVersion, kind: item.kind || kind }));
    },
    async get(group, version, kind, namespace, name) {
      const path = listPath(await pluralOf(group, version, kind), group, version, namespace);
      return (await proxy.request(`${path}/${encodeURIComponent(name)}`)) as K8sObject;
    },
  };
}

/** The API path of a kind's list: namespaced, or cluster-wide when `namespace` is `undefined`. */
function listPath(plural: string, group: string, version: string, namespace: string | undefined): string {
  const root = group === '' ? `/api/${version}` : `/apis/${group}/${version}`;
  return namespace ? `${root}/namespaces/${encodeURIComponent(namespace)}/${plural}` : `${root}/${plural}`;
}

/** Fetches `GET /apis/<group>/<version>` (or `/api/<version>`), keyed by kind. */
async function apiResources(proxy: HeadlampApiProxy, group: string, version: string): Promise<Map<string, string>> {
  const body = await proxy.request(group === '' ? `/api/${version}` : `/apis/${group}/${version}`);
  const resources: unknown = (body as { resources?: unknown } | null)?.resources;
  const byKind = new Map<string, string>();
  if (Array.isArray(resources)) {
    for (const resource of resources) {
      const name = (resource as { name?: unknown } | null)?.name;
      const kind = (resource as { kind?: unknown } | null)?.kind;
      // Subresources such as `deployments/status` have a slash and no kind.
      if (typeof name === 'string' && typeof kind === 'string' && !name.includes('/')) {
        byKind.set(kind, name);
      }
    }
  }
  return byKind;
}

/** The `items` of a Kubernetes list body. */
function listItems(body: unknown): K8sObject[] {
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as K8sObject[]) : [];
}

/**
 * The HTTP status of a failed cluster request, when the rejection carries one:
 * a numeric `status` or `code`, else a status number or its Kubernetes reason
 * spelled out in the message. `undefined` when neither is there.
 */
export function httpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  for (const key of ['status', 'code']) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'string' && /^\d{3}$/.test(value)) {
      return Number(value);
    }
  }
  const message = describeError(error);
  if (/\b403\b|forbidden/i.test(message)) {
    return 403;
  }
  if (/\b404\b|not found/i.test(message)) {
    return 404;
  }
  return undefined;
}

/** An error message for a failed cluster request, whatever Headlamp rejected with. */
export function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return String(error);
}
