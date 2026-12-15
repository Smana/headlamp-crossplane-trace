import type { K8sEvent, K8sObject, ResourceRef, TraceNode, TraceNodePresence } from './types';

/**
 * Stable identity of a traced object: `apiVersion/kind/namespace/name`.
 *
 * Cluster-scoped resources get an empty namespace segment, so the key always
 * has four segments.
 */
export function nodeId(apiVersion: string, kind: string, namespace: string, name: string): string {
  return `${apiVersion}/${kind}/${namespace}/${name}`;
}

function objectId(object: K8sObject): string {
  return nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name);
}

/**
 * The namespace of a composed resource named by a `spec.crossplane.resourceRefs`
 * entry of the object in `namespace` (`''` for a cluster-scoped one).
 *
 * A `Cluster` composite has no namespace, and names the namespace of each
 * composed resource in `ref.namespace`; a composed resource of such a
 * reference without a `namespace` is cluster-scoped. A `Namespaced` composite
 * composes resources in its own namespace, where its references carry no
 * `namespace`; a reference that names one is read there.
 */
function refNamespace(ref: ResourceRef, namespace: string): string {
  return ref.namespace ?? namespace;
}

function resourceRefId(ref: ResourceRef, namespace: string): string {
  return nodeId(ref.apiVersion, ref.kind, refNamespace(ref, namespace), ref.name);
}

/**
 * Builds the trace tree of a Crossplane v2 composite resource, `Namespaced`
 * or `Cluster` scoped.
 *
 * The root's composed resources are resolved through
 * `spec.crossplane.resourceRefs`: in the root's namespace for a `Namespaced`
 * composite, and in the `namespace` of each reference for a `Cluster` one
 * (`refNamespace`). Children of a node are, in this order and without
 * duplicates:
 * - every object listed in the node's `spec.crossplane.resourceRefs`, and
 * - every object in `objects` whose `metadata.ownerReferences` points at the node's `uid`.
 *
 * A reference whose object is not in `objects` still becomes a child: its
 * presence is `'not-readable'` when its id is in `unreadableIds`, `'missing'`
 * otherwise. A reference whose id is already on the path from the root is
 * left out, so cycles in the object set cannot recurse forever.
 *
 * Pure: nothing is mutated and no React or Headlamp code is involved.
 */
export function buildTrace(
  root: K8sObject,
  objects: K8sObject[],
  events: K8sEvent[] = [],
  unreadableIds: ReadonlySet<string> = new Set()
): TraceNode {
  const byId = new Map<string, K8sObject>();
  const ownedByUid = new Map<string, K8sObject[]>();
  for (const object of objects) {
    const id = objectId(object);
    if (!byId.has(id)) {
      byId.set(id, object);
    }
    for (const owner of object.metadata.ownerReferences ?? []) {
      const owned = ownedByUid.get(owner.uid);
      if (owned) {
        owned.push(object);
      } else {
        ownedByUid.set(owner.uid, [object]);
      }
    }
  }

  return nodeFor(root, byId, ownedByUid, events, unreadableIds, new Set([objectId(root)]));
}

/** Builds the node for a cluster object that was read, and for each of its children. */
function nodeFor(
  object: K8sObject,
  byId: Map<string, K8sObject>,
  ownedByUid: Map<string, K8sObject[]>,
  events: K8sEvent[],
  unreadableIds: ReadonlySet<string>,
  ancestors: Set<string>
): TraceNode {
  const namespace = object.metadata.namespace ?? '';
  const uid = object.metadata.uid;
  const node: TraceNode = {
    id: objectId(object),
    apiVersion: object.apiVersion,
    kind: object.kind,
    name: object.metadata.name,
    namespace,
    presence: 'present',
    object,
    events: eventsFor({ kind: object.kind, name: object.metadata.name, namespace, uid }, events),
    children: [],
  };
  if (uid !== undefined) {
    node.uid = uid;
  }

  // Ids already listed as children of this node, starting with the node itself.
  const childIds = new Set<string>([node.id]);
  for (const ref of object.spec?.crossplane?.resourceRefs ?? []) {
    const id = resourceRefId(ref, namespace);
    if (childIds.has(id)) {
      continue;
    }
    childIds.add(id);

    // A reference back up the path is cut, whether or not its object is in `objects`.
    if (ancestors.has(id)) {
      continue;
    }

    const child = byId.get(id);
    if (child) {
      ancestors.add(id);
      node.children.push(nodeFor(child, byId, ownedByUid, events, unreadableIds, ancestors));
      ancestors.delete(id);
    } else {
      node.children.push(placeholderFor(ref, namespace, id, events, unreadableIds));
    }
  }

  if (uid !== undefined) {
    for (const owned of ownedByUid.get(uid) ?? []) {
      const id = objectId(owned);
      if (childIds.has(id) || ancestors.has(id)) {
        continue;
      }
      childIds.add(id);
      ancestors.add(id);
      node.children.push(nodeFor(owned, byId, ownedByUid, events, unreadableIds, ancestors));
      ancestors.delete(id);
    }
  }

  return node;
}

/** Builds the child node of a reference whose object is not in the object set. */
function placeholderFor(
  ref: ResourceRef,
  namespace: string,
  id: string,
  events: K8sEvent[],
  unreadableIds: ReadonlySet<string>
): TraceNode {
  const presence: TraceNodePresence = unreadableIds.has(id) ? 'not-readable' : 'missing';
  const resolvedNamespace = refNamespace(ref, namespace);
  return {
    id,
    apiVersion: ref.apiVersion,
    kind: ref.kind,
    name: ref.name,
    namespace: resolvedNamespace,
    presence,
    events: eventsFor({ kind: ref.kind, name: ref.name, namespace: resolvedNamespace }, events),
    children: [],
  };
}

/** The events about one object: those whose `involvedObject.uid` is the object's uid, or whose kind, name and namespace are the object's. */
function eventsFor(
  target: { kind: string; name: string; namespace: string; uid?: string },
  events: K8sEvent[]
): K8sEvent[] {
  return events.filter((event) => {
    const involved = event.involvedObject;
    if (target.uid !== undefined && involved.uid === target.uid) {
      return true;
    }
    return (
      involved.kind === target.kind && involved.name === target.name && (involved.namespace ?? '') === target.namespace
    );
  });
}
