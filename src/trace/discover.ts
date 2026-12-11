import type { K8sObject } from './types';

/**
 * Discovers the composite resource kinds a Crossplane v2 installation serves,
 * from its `CompositeResourceDefinition`s.
 *
 * Pure: nothing is mutated and no React or Headlamp code is involved.
 */

/** A namespaced composite resource kind, as one `CompositeResourceDefinition` serves it. */
export interface CompositeKind {
  group: string;
  /** The version the list reads. */
  version: string;
  /** `${group}/${version}`. */
  apiVersion: string;
  kind: string;
  /** The plural resource name, for the API path. */
  plural: string;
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
 * The namespaced composite kinds defined by the `CompositeResourceDefinition`s
 * in `xrds`, sorted by kind and then by `apiVersion`.
 *
 * Only definitions with `spec.scope: Namespaced` are kept: those are the
 * Crossplane v2 composite resources. A `Cluster` scoped definition belongs to
 * the classic claim flow, which the plugin does not show. Of each definition's
 * served versions, the one marked `storage` is read when it is served, and
 * otherwise the first served one.
 */
export function discoverCompositeKinds(xrds: readonly K8sObject[]): CompositeKind[] {
  const kinds: CompositeKind[] = [];
  for (const xrd of xrds) {
    const kind = compositeKindOf(xrd);
    if (kind) {
      kinds.push(kind);
    }
  }
  return kinds.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.apiVersion, b.apiVersion));
}

/** The composite kind one definition serves, or `null` when it defines none. */
function compositeKindOf(xrd: K8sObject): CompositeKind | null {
  if (xrd.kind !== 'CompositeResourceDefinition' || !xrd.spec) {
    return null;
  }

  const spec = xrd.spec as {
    group?: unknown;
    scope?: unknown;
    names?: unknown;
    versions?: unknown;
  };
  if (spec.scope !== 'Namespaced') {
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

  return { group, version, apiVersion: `${group}/${version}`, kind, plural };
}

/** The served version to read: the storage version when it is served, else the first served one. */
function listVersion(versions: unknown): string | undefined {
  if (!Array.isArray(versions)) {
    return undefined;
  }
  const served: string[] = [];
  let stored: string | undefined;
  for (const value of versions) {
    const entry = record(value);
    const name = text(entry?.name);
    if (entry === undefined || name === undefined || !/^v\d/.test(name)) {
      continue;
    }
    if (entry.storage === true) {
      stored ??= name;
    }
    if (entry.served === true) {
      served.push(name);
    }
  }
  return served.includes(stored ?? '') ? stored : served[0];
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
