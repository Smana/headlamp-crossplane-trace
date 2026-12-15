/**
 * Types for the trace builder.
 *
 * These describe only the parts of Kubernetes and Crossplane v2 objects that
 * the trace reads. Everything else on a live object is kept as-is at runtime
 * but is typed as `unknown`, so the builder never depends on a generated
 * client library.
 */

/** `metadata` fields the trace reads. */
export interface K8sObjectMeta {
  name: string;
  /** Absent on cluster-scoped resources. */
  namespace?: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: OwnerRef[];
  [extra: string]: unknown;
}

/** A `metav1.Condition`, as used by Crossplane, gateway API and friends. */
export interface K8sCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
  observedGeneration?: number;
  [extra: string]: unknown;
}

/** A reference to another object: `apiVersion`, `kind` and `name`. */
export interface ResourceRef {
  apiVersion: string;
  kind: string;
  name: string;
  /**
   * The namespace of the referenced object. A `Cluster` composite names it on
   * every `spec.crossplane.resourceRefs` entry; a `Namespaced` composite
   * leaves it out, and its composed resources are looked up in its own namespace.
   */
  namespace?: string;
}

/** A `metadata.ownerReferences` entry. */
export interface OwnerRef {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller?: boolean;
  blockOwnerDeletion?: boolean;
}

/** The object a Kubernetes `Event` is about. */
export interface InvolvedObject {
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
  uid?: string;
  fieldPath?: string;
  [extra: string]: unknown;
}

/** A Kubernetes core/v1 Event. */
export interface K8sEvent {
  apiVersion: string;
  kind: string;
  metadata: K8sObjectMeta;
  involvedObject: InvolvedObject;
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  [extra: string]: unknown;
}

/** Any Kubernetes object, including Crossplane composites and claims. */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: K8sObjectMeta;
  /** `spec.crossplane.resourceRefs` is the Crossplane v2 link from a composite to its composed resources. */
  spec?: {
    crossplane?: {
      resourceRefs?: ResourceRef[];
      [extra: string]: unknown;
    };
    [extra: string]: unknown;
  };
  status?: {
    conditions?: K8sCondition[];
    [extra: string]: unknown;
  };
  [extra: string]: unknown;
}

/** Whether a node's object could be read from the cluster object set. */
export type TraceNodePresence = 'present' | 'missing' | 'not-readable';

/** One node of the trace tree. */
export interface TraceNode {
  /** Stable key: `apiVersion/kind/namespace/name`, with an empty namespace segment for cluster-scoped resources. */
  id: string;
  apiVersion: string;
  kind: string;
  name: string;
  /** Empty string for cluster-scoped resources. */
  namespace: string;
  uid?: string;
  presence: TraceNodePresence;
  /** The cluster object. Absent when `presence` is `'missing'` or `'not-readable'`. */
  object?: K8sObject;
  /** Events whose `involvedObject` is this node. */
  events: K8sEvent[];
  /** Composed resources (`spec.crossplane.resourceRefs`) and owned objects (`metadata.ownerReferences`), in that order. */
  children: TraceNode[];
}
