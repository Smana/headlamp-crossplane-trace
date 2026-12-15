import type { K8sObject } from './types';

/**
 * Discovers the composite resource kinds a Crossplane v2 installation serves,
 * from its `CompositeResourceDefinition`s.
 *
 * Both scopes of the v2 API are kept: `Namespaced` composites, which live in a
 * namespace, and `Cluster` composites, which are cluster-scoped and name the
 * namespace of each composed resource in `spec.crossplane.resourceRefs`. A
 * definition with the `LegacyCluster` scope belongs to the classic claim flow
 * of Crossplane v1 and is not traced; it is reported in `skippedLegacyCluster`
 * so the list can say so, instead of disappearing.
 *
 * Pure: nothing is mutated and no React or Headlamp code is involved.
 */

/** The scope of a composite resource kind that the plugin traces. */
export type CompositeScope = 'Namespaced' | 'Cluster';

/** A composite resource kind, as one `CompositeResourceDefinition` serves it. */
export interface CompositeKind {
  group: string;
  /** The version the list reads. */
  version: string;
  /** `${group}/${version}`. */
  apiVersion: string;
  kind: string;
  /** The plural resource name, for the API path. */
  plural: string;
  /** `Cluster` for a cluster-scoped composite, `Namespaced` for one that lives in a namespace. */
  scope: CompositeScope;
}

/** A definition the plugin does not trace, with what is known of the kind it defines. */
export interface SkippedDefinition {
  /** The `metadata.name` of the definition. */
  name: string;
  /** The API group of the defined kind, when the definition names one. */
  group?: string;
  /** The kind the definition defines, when it names one. */
  kind?: string;
}

/** The composite kinds of a set of definitions, and the definitions left out of them. */
export interface CompositeKinds {
  /** The `Namespaced` and `Cluster` kinds, sorted by kind and then by `apiVersion`. */
  kinds: CompositeKind[];
  /** The `LegacyCluster` definitions, which the plugin does not trace, sorted by name. */
  skippedLegacyCluster: SkippedDefinition[];
}

/** The part of an `apiVersion` the API path needs. */
export interface GroupVersion {
  /** Empty for the core group (`v1`). */
  group: string;
  version: string;
}

/** Splits `group/version`, or the core group's bare `version`. */
export function splitApiVersion(apiVersion: string): GroupVersion {
  const slash = apiVersion.indexOf('/');
  if (slash === -1) {
    return { group: '', version: apiVersion };
  }
  return { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

/**
 * The composite kinds defined by the `CompositeResourceDefinition`s in `xrds`.
 *
 * A definition is read in the shape of either API version of the group
 * `apiextensions.crossplane.io`: a `v1` spec marks the versions it serves and
 * the one it stores, and a `v2` spec lists its versions without those marks,
 * in which case every version counts as served. Of the served versions, the
 * storage version is read when it is served, and otherwise the first served
 * one.
 *
 * A definition without `spec.scope` defines a `Namespaced` kind. One with the
 * scope `LegacyCluster` is reported in `skippedLegacyCluster`; objects that are
 * not definitions are ignored.
 */
export function discoverCompositeKinds(xrds: readonly K8sObject[]): CompositeKinds {
  const kinds: CompositeKind[] = [];
  const skippedLegacyCluster: SkippedDefinition[] = [];
  for (const xrd of xrds) {
    if (xrd.kind !== 'CompositeResourceDefinition' || !xrd.spec) {
      continue;
    }
    if (isLegacyCluster(xrd.spec)) {
      const skipped = skippedDefinitionOf(xrd);
      if (skipped) {
        skippedLegacyCluster.push(skipped);
      }
      continue;
    }
    const kind = compositeKindOf(xrd);
    if (kind) {
      kinds.push(kind);
    }
  }
  return {
    kinds: kinds.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.apiVersion, b.apiVersion)),
    skippedLegacyCluster: skippedLegacyCluster.sort((a, b) => compareText(a.name, b.name)),
  };
}

/** The shape of the spec of a definition that discovery reads, in either API version of the group. */
interface DefinitionSpec {
  group?: unknown;
  scope?: unknown;
  names?: unknown;
  versions?: unknown;
}

function specOf(xrd: K8sObject): DefinitionSpec {
  return record(xrd.spec) ?? {};
}

/** Whether the definition has the `LegacyCluster` scope, which the plugin does not trace. */
function isLegacyCluster(spec: unknown): boolean {
  return record(spec)?.scope === 'LegacyCluster';
}

/** The `LegacyCluster` definition as one to report, or `undefined` when it has no name. */
function skippedDefinitionOf(xrd: K8sObject): SkippedDefinition | undefined {
  const name = text(xrd.metadata.name);
  if (name === undefined) {
    return undefined;
  }
  const spec = specOf(xrd);
  const names = record(spec.names);
  const skipped: SkippedDefinition = { name };
  const group = text(spec.group);
  const kind = text(names?.kind);
  if (group !== undefined) {
    skipped.group = group;
  }
  if (kind !== undefined) {
    skipped.kind = kind;
  }
  return skipped;
}

/** The composite kind one definition serves, or `null` when it defines none the plugin traces. */
function compositeKindOf(xrd: K8sObject): CompositeKind | null {
  const spec = specOf(xrd);
  // A definition without a scope defines a namespaced kind; any scope other
  // than `Namespaced` and `Cluster` is not one the plugin traces.
  const scope: CompositeScope | undefined =
    spec.scope === undefined || spec.scope === 'Namespaced' ? 'Namespaced' : spec.scope === 'Cluster' ? 'Cluster' : undefined;
  if (scope === undefined) {
    return null;
  }

  const group = text(spec.group);
  const names = record(spec.names);
  const kind = text(names?.kind);
  const plural = text(names?.plural);
  const version = listVersion(spec.versions);
  if (group === undefined || kind === undefined || plural === undefined || version === undefined) {
    return null;
  }

  return { group, version, apiVersion: `${group}/${version}`, kind, plural, scope };
}

/**
 * The version to read: the storage version when it is served, else the first
 * served one. When no version says whether it is served, every version is: the
 * shape of an `apiextensions.crossplane.io/v2` definition, which marks neither
 * `served` nor `storage`.
 */
function listVersion(versions: unknown): string | undefined {
  if (!Array.isArray(versions)) {
    return undefined;
  }
  const listed: string[] = [];
  const served: string[] = [];
  let stored: string | undefined;
  // Whether any version says if it is served: a `v1` definition says, a `v2` one does not.
  let markedServed = false;
  for (const value of versions) {
    const entry = record(value);
    const name = text(entry?.name);
    if (entry === undefined || name === undefined || !/^v\d/.test(name)) {
      continue;
    }
    listed.push(name);
    if (entry.storage === true) {
      stored ??= name;
    }
    if (typeof entry.served === 'boolean') {
      markedServed = true;
    }
    if (entry.served === true) {
      served.push(name);
    }
  }
  const servedVersions = served.length > 0 || markedServed ? served : listed;
  return servedVersions.includes(stored ?? '') ? stored : servedVersions[0];
}

/** A non-empty string, or `undefined`. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A plain object, or `undefined`. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Code point order, so the result does not depend on a locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
