import { describe, expect, it } from 'vitest';
import { discoverCompositeKinds, splitApiVersion } from './discover';
import type { K8sObject } from './types';

/** A `CompositeResourceDefinition` for a composite kind, in the `v1` shape of the group unless told otherwise. */
function xrd(
  group: string,
  kind: string,
  plural: string,
  versions: { name: string; served?: boolean; storage?: boolean }[],
  scope?: 'Namespaced' | 'Cluster' | 'LegacyCluster'
): K8sObject {
  return {
    apiVersion: 'apiextensions.crossplane.io/v1',
    kind: 'CompositeResourceDefinition',
    metadata: { name: `${plural}.${group}` },
    spec: {
      group,
      ...(scope === undefined ? {} : { scope }),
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
const FLEET = xrd('fleets.example.dev', 'Fleet', 'fleets', [{ name: 'v1', served: true, storage: true }], 'Cluster');

describe('discoverCompositeKinds', () => {
  it('finds every namespaced composite kind, whatever its group, kind or plural', () => {
    expect(discoverCompositeKinds([VAULT, GIANT])).toEqual({
      kinds: [
        { group: 'giants.example.net', version: 'v1', apiVersion: 'giants.example.net/v1', kind: 'Giant', plural: 'giants', scope: 'Namespaced' },
        { group: 'vaults.example.org', version: 'v1', apiVersion: 'vaults.example.org/v1', kind: 'Vault', plural: 'vaults', scope: 'Namespaced' },
      ],
      skippedLegacyCluster: [],
    });
  });

  it('keeps cluster-scoped definitions next to namespaced ones, each with its scope', () => {
    expect(discoverCompositeKinds([VAULT, FLEET])).toEqual({
      kinds: [
        { group: 'fleets.example.dev', version: 'v1', apiVersion: 'fleets.example.dev/v1', kind: 'Fleet', plural: 'fleets', scope: 'Cluster' },
        { group: 'vaults.example.org', version: 'v1', apiVersion: 'vaults.example.org/v1', kind: 'Vault', plural: 'vaults', scope: 'Namespaced' },
      ],
      skippedLegacyCluster: [],
    });
  });

  it('treats a definition without a scope as namespaced', () => {
    expect(discoverCompositeKinds([GIANT]).kinds[0].scope).toBe('Namespaced');
  });

  it('reads the storage version when it is served, else the first served version', () => {
    const unserved = xrd('a.example', 'A', 'as', [
      { name: 'v1', served: false, storage: true },
      { name: 'v2beta1', served: true },
      { name: 'v2', served: true },
    ]);
    expect(discoverCompositeKinds([unserved]).kinds[0].version).toBe('v2beta1');
    expect(discoverCompositeKinds([GIANT]).kinds[0].version).toBe('v1');
  });

  it('reads the v2 shape of a definition, whose versions mark neither served nor storage', () => {
    const v2: K8sObject = {
      ...xrd('giant.example.net', 'Giant', 'giants', []),
      apiVersion: 'apiextensions.crossplane.io/v2',
      spec: { group: 'giant.example.net', scope: 'Cluster', names: { kind: 'Giant', plural: 'giants' }, versions: [{ name: 'v1' }, { name: 'v1beta1' }] },
    };

    // Every version is served, and none is marked as stored: the first one is read.
    expect(discoverCompositeKinds([v2]).kinds).toEqual([
      { group: 'giant.example.net', version: 'v1', apiVersion: 'giant.example.net/v1', kind: 'Giant', plural: 'giants', scope: 'Cluster' },
    ]);
  });

  it('reads a v1 definition whose served versions are marked but whose storage version is not, as the first served one', () => {
    const unmarked = xrd('a.example', 'A', 'as', [{ name: 'v2', served: true }, { name: 'v1', served: true }]);
    expect(discoverCompositeKinds([unmarked]).kinds[0].version).toBe('v2');
  });

  it('reports LegacyCluster definitions as skipped, instead of dropping them silently', () => {
    const legacy = xrd('legacy.example.net', 'LegacyGiant', 'legacygiants', [{ name: 'v1', served: true, storage: true }], 'LegacyCluster');

    expect(discoverCompositeKinds([legacy, FLEET])).toEqual({
      kinds: [
        { group: 'fleets.example.dev', version: 'v1', apiVersion: 'fleets.example.dev/v1', kind: 'Fleet', plural: 'fleets', scope: 'Cluster' },
      ],
      skippedLegacyCluster: [{ name: 'legacygiants.legacy.example.net', group: 'legacy.example.net', kind: 'LegacyGiant' }],
    });
  });

  it('lists the skipped LegacyCluster definitions by name, with whatever of the kind they name', () => {
    const zulu = xrd('z.example', 'Z', 'zs', [], 'LegacyCluster');
    const alpha: K8sObject = {
      apiVersion: 'apiextensions.crossplane.io/v2',
      kind: 'CompositeResourceDefinition',
      metadata: { name: 'as.a.example' },
      spec: { scope: 'LegacyCluster', versions: [] },
    };

    expect(discoverCompositeKinds([zulu, alpha]).skippedLegacyCluster).toEqual([
      { name: 'as.a.example' },
      { name: 'zs.z.example', group: 'z.example', kind: 'Z' },
    ]);
    expect(discoverCompositeKinds([zulu, alpha]).kinds).toEqual([]);
  });

  it('ignores objects that are not definitions, and a scope that names neither of the traced ones nor LegacyCluster', () => {
    const pod: K8sObject = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' } };
    const odd = { ...xrd('odd.example', 'Odd', 'odds', [{ name: 'v1', served: true, storage: true }]), spec: { group: 'odd.example', scope: 'Global', names: { kind: 'Odd', plural: 'odds' }, versions: [{ name: 'v1', served: true, storage: true }] } };

    expect(discoverCompositeKinds([pod, odd])).toEqual({ kinds: [], skippedLegacyCluster: [] });
  });

  it('leaves out a definition that names no served version or no plural', () => {
    const unserved = xrd('a.example', 'A', 'as', [{ name: 'v1', served: false, storage: true }]);
    const nameless = { ...xrd('b.example', 'B', 'bs', []), spec: { group: 'b.example', scope: 'Namespaced', names: { kind: 'B' }, versions: [{ name: 'v1', served: true }] } };
    expect(discoverCompositeKinds([unserved, nameless])).toEqual({ kinds: [], skippedLegacyCluster: [] });
  });

  it('does not mutate its input', () => {
    const xrds = [VAULT, GIANT, FLEET];
    const before = JSON.stringify(xrds);
    discoverCompositeKinds(xrds);
    expect(JSON.stringify(xrds)).toBe(before);
  });
});

describe('splitApiVersion', () => {
  it('splits a group from its version and leaves the core group empty', () => {
    expect(splitApiVersion('apps/v1')).toEqual({ group: 'apps', version: 'v1' });
    expect(splitApiVersion('gateway.networking.k8s.io/v1')).toEqual({ group: 'gateway.networking.k8s.io', version: 'v1' });
    expect(splitApiVersion('v1')).toEqual({ group: '', version: 'v1' });
  });
});
