import type { ComponentType } from 'react';
import type { K8sObject } from '../trace/types';
import { TRACE_ROUTE } from './rows';

/**
 * The few Headlamp plugin APIs this plugin uses, typed structurally.
 *
 * The plugin does not depend on a Headlamp npm package: Headlamp's own build
 * hands a plugin its library as the `globalThis.pluginLib` object, the same
 * object the published package's imports resolve to. `headlampPluginLib` reads
 * it when the plugin runs inside Headlamp, and returns `null` anywhere else
 * (Storybook, tests), where nothing is registered.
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
   * so the trace page reads them here first.
   */
  useParams?(): Record<string, string | undefined>;
}

/** Headlamp's `Utils`, as far as the plugin uses it. */
export interface HeadlampUtils {
  /** The cluster of the page Headlamp is on: the `<cluster>` of `/c/<cluster>/`, `undefined` outside a cluster. */
  getCluster?(): string | undefined;
}

/** The members of Headlamp's `pluginLib` the plugin uses. */
export interface HeadlampPluginLib {
  registerSidebarEntry(entry: HeadlampSidebarEntry): void;
  registerRoute(route: HeadlampRoute): void;
  ApiProxy: HeadlampApiProxy;
  ReactRouter?: HeadlampRouter;
  Utils?: HeadlampUtils;
}

/** The sidebar entry the plugin registers. */
export const SIDEBAR_NAME = 'crossplane';

/** The Iconify icon of the `Crossplane` sidebar entry: a sitemap, for composites and their composed resources. */
export const SIDEBAR_ICON = 'mdi:sitemap-outline';

/** The in-app path of the composite resource list. */
export const LIST_PATH = '/crossplane';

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
 */
export function registerPlugin(
  lib: Pick<HeadlampPluginLib, 'registerSidebarEntry' | 'registerRoute'>,
  pages: { list: HeadlampRoute['component']; trace: HeadlampRoute['component'] }
): void {
  lib.registerSidebarEntry({
    parent: null,
    name: SIDEBAR_NAME,
    label: 'Crossplane',
    url: LIST_PATH,
    useClusterURL: true,
    icon: SIDEBAR_ICON,
  });
  lib.registerRoute({ path: LIST_PATH, exact: true, sidebar: SIDEBAR_NAME, component: pages.list });
  lib.registerRoute({ path: TRACE_ROUTE, sidebar: SIDEBAR_NAME, component: pages.trace });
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
 * The parameters of the trace route, `TRACE_ROUTE`, of the page the plugin is
 * on: `group`, `version`, `kind`, `namespace` and `name`.
 *
 * The first source that names all five is used: what React Router's
 * `useParams()` gave, then the `match` React Router v5 passed to the route
 * component, then the page's path `/crossplane/trace/:group/:version/:kind/:namespace/:name`,
 * with or without its `/c/<cluster>` prefix, whose segments are decoded the
 * way React Router decodes route parameters. `undefined` when none of them
 * names a resource.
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
