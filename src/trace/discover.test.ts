import { describe, expect, it } from 'vitest';
import { discoverCompositeKinds, splitApiVersion } from './discover';
import type { K8sObject } from './types';

/** A `CompositeResourceDefinition` for a namespaced composite kind. */
function xrd(group: string, kind: string, plural: string, versions: { name: string; served?: boolean; storage?: boolean }[], scope = 'Namespaced'): K8sObject {
  return {
    apiVersion: 'apiextensions.crossplane.io/v1',
    kind: 'CompositeResourceDefinition',
    metadata: { name: `${plural}.${group}` },
    spec: {
      group,
      scope,
      names: { kind, plural },
      versions,
    },
  };
}

const GIANT = xrd('giants.example.net', 'Giant', 'giants', [
  { name: 'v1alpha1', served: false, storage: false },
  { name: 'v1beta1', served: true, storage: false },
  { name: 'v1', served: true, storage: true },
]);
const VAULT = xrd('vaults.example.org', 'Vault', 'vaults', [{ name: 'v1', served: true, storage: true }]);

describe('discoverCompositeKinds', () => {
  it('finds every namespaced composite kind, whatever its group, kind or plural', () => {
    expect(discoverCompositeKinds([VAULT, GIANT])).toEqual([
      { group: 'giants.example.net', version: 'v1', apiVersion: 'giants.example.net/v1', kind: 'Giant', plural: 'giants' },
      { group: 'vaults.example.org', version: 'v1', apiVersion: 'vaults.example.org/v1', kind: 'Vault', plural: 'vaults' },
    ]);
  });

  it('reads the storage version when it is served, else the first served version', () => {
    const unserved = xrd('a.example', 'A', 'as', [
      { name: 'v1', served: false, storage: true },
      { name: 'v2beta1', served: true },
      { name: 'v2', served: true },
    ]);
    expect(discoverCompositeKinds([unserved])[0].version).toBe('v2beta1');
    expect(discoverCompositeKinds([GIANT])[0].version).toBe('v1');
  });

  it('leaves out cluster-scoped definitions, which belong to the claim flow, and objects that are not definitions', () => {
    const cluster = xrd('cluster.example', 'Cluster', 'clusters', [{ name: 'v1', served: true, storage: true }], 'Cluster');
    const pod: K8sObject = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' } };
    expect(discoverCompositeKinds([cluster, pod])).toEqual([]);
  });

  it('leaves out a definition that names no served version or no plural', () => {
    const unserved = xrd('a.example', 'A', 'as', [{ name: 'v1', served: false, storage: true }]);
    const nameless = { ...xrd('b.example', 'B', 'bs', []), spec: { group: 'b.example', scope: 'Namespaced', names: { kind: 'B' }, versions: [{ name: 'v1', served: true }] } };
    expect(discoverCompositeKinds([unserved, nameless])).toEqual([]);
  });

  it('does not mutate its input', () => {
    const before = JSON.stringify([VAULT, GIANT]);
    discoverCompositeKinds([VAULT, GIANT]);
    expect(JSON.stringify([VAULT, GIANT])).toBe(before);
  });
});

describe('splitApiVersion', () => {
  it('splits a group from its version and leaves the core group empty', () => {
    expect(splitApiVersion('apps/v1')).toEqual({ group: 'apps', version: 'v1' });
    expect(splitApiVersion('gateway.networking.k8s.io/v1')).toEqual({ group: 'gateway.networking.k8s.io', version: 'v1' });
    expect(splitApiVersion('v1')).toEqual({ group: '', version: 'v1' });
  });
});
