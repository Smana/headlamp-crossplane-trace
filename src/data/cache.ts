import type { K8sObject } from '../trace/types';

/**
 * A small in-memory cache of per-object results, keyed by `uid` and
 * `resourceVersion`.
 *
 * A Kubernetes object's `uid` names it for its whole life and its
 * `resourceVersion` names one version of its contents, so the pair identifies
 * exactly what a computation read: the same pair gives the same answer, and
 * any change to the object (a new condition, a new annotation, a new spec)
 * arrives with a new `resourceVersion` and misses. The composite resource
 * list uses it to keep a row that did not change the very same object across
 * snapshots, so React skips re-rendering it, and to share that row with the
 * other readers of the same composite.
 *
 * The cache holds values, never objects read from the cluster: an entry is
 * the result computed from one version of an object, not that version.
 *
 * Pure TypeScript: nothing here imports React or Headlamp.
 */

/** The identity of one version of one object. */
export interface CacheKey {
  uid: string;
  resourceVersion: string;
}

/** The operations of the cache. */
export interface ObjectCache<T> {
  /** The value stored for this version of the object, or `undefined` when there is none. */
  get(uid: string, resourceVersion: string): T | undefined;
  /** Stores `value` for this version of the object, replacing what was there. */
  set(uid: string, resourceVersion: string, value: T): void;
  /**
   * Forgets this version of the object, or every version of it when
   * `resourceVersion` is left out. Forgetting an object that has no entry
   * changes nothing.
   */
  invalidate(uid: string, resourceVersion?: string): void;
  /** Forgets every entry. */
  clear(): void;
  /** How many versions of how many objects are stored. */
  readonly size: number;
}

/**
 * A cache of `T` per version per object. Versions are kept apart, so the
 * newest and an older version of one object never share an entry, and a value
 * is never handed out for a version it was not computed from.
 */
export function createObjectCache<T>(): ObjectCache<T> {
  /** Every version of one object, by `resourceVersion`, by `uid`. */
  const entries = new Map<string, Map<string, T>>();

  return {
    get(uid, resourceVersion) {
      return entries.get(uid)?.get(resourceVersion);
    },
    set(uid, resourceVersion, value) {
      let versions = entries.get(uid);
      if (!versions) {
        versions = new Map();
        entries.set(uid, versions);
      }
      versions.set(resourceVersion, value);
    },
    invalidate(uid, resourceVersion) {
      if (resourceVersion === undefined) {
        entries.delete(uid);
        return;
      }
      const versions = entries.get(uid);
      if (!versions) {
        return;
      }
      versions.delete(resourceVersion);
      if (versions.size === 0) {
        entries.delete(uid);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      let count = 0;
      for (const versions of entries.values()) {
        count += versions.size;
      }
      return count;
    },
  };
}

/**
 * The key of `object` in the cache, or `undefined` when the object carries no
 * `uid` or no `resourceVersion`: an object the API server has not versioned
 * yet cannot be told apart from its other versions, so it is not cached.
 */
export function keyOf(object: K8sObject): CacheKey | undefined {
  const uid = object.metadata.uid;
  const resourceVersion = object.metadata.resourceVersion;
  if (typeof uid !== 'string' || uid === '' || typeof resourceVersion !== 'string' || resourceVersion === '') {
    return undefined;
  }
  return { uid, resourceVersion };
}
