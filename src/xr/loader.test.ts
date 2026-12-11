import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { ClusterReader } from './headlamp';
import { loadSnapshot, XRD } from './loader';

function xrd(group: string, kind: string, plural: string): K8sObject {
  return {
    apiVersion: 'apiextensions.k8s.io/v1',
    kind: 'CompositeResourceDefinition',
    metadata: { name: `${plural}.${group}` },
    spec: { group, scope: 'Namespaced', names: { kind, plural }, versions: [{ name: 'v1', served: true, storage: true }] },
  };
}

const GIANT: K8sObject = {
  apiVersion: 'giant.example.net/v1',
  kind: 'Giant',
  metadata: { name: 'ogre', namespace: 'demo', uid: 'giant-uid' },
  spec: {
    crossplane: {
      resourceRefs: [
        { apiVersion: 'v1', kind: 'Service', name: 'ogre' },
        { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'ogre' },
        { apiVersion: 'apps/v1', kind: 'Deployment', name: 'secret' },
      ],
    },
  },
  status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Creating' }] },
};

const SERVICE: K8sObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'ogre', namespace: 'demo' } };
const VAULT: K8sObject = {
  apiVersion: 'vaults.example.org/v1',
  kind: 'Vault',
  metadata: { name: 'ogre', namespace: 'demo' },
  status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Locked' }] },
};
const EVENT: K8sEvent = {
  apiVersion: 'v1',
  kind: 'Event',
  metadata: { name: 'ogre.abc', namespace: 'demo' },
  involvedObject: { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'ogre', namespace: 'demo' },
  type: 'Warning',
  reason: 'VaultSealed',
  message: 'The vault is sealed.',
};

/** A reader that answers from a map keyed by `group/version/kind`, and records the requests. */
function fakeReader(answers: Record<string, K8sObject[] | Error>): ClusterReader & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    async get() {
      throw new Error('the composite resource list does not read single objects');
    },
    async list(group, version, kind) {
      const key = `${group}/${version}/${kind}`;
      requests.push(key);
      const answer = answers[key];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer ?? [];
    },
  };
}

describe('loadSnapshot', () => {
  it('discovers the composite kinds from the definitions and lists each of them and of the referenced kinds', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: [xrd('giant.example.net', 'Giant', 'giants')],
      'giant.example.net/v1/Giant': [GIANT],
      'apps/v1/Deployment': [],
      '/v1/Service': [SERVICE],
      'vaults.example.org/v1/Vault': [VAULT],
      '/v1/Event': [EVENT],
    });

    const snapshot = await loadSnapshot(reader);

    expect(reader.requests).toEqual([
      'apiextensions.k8s.io/v1/CompositeResourceDefinition',
      'giant.example.net/v1/Giant',
      '/v1/Service',
      'vaults.example.org/v1/Vault',
      'apps/v1/Deployment',
      '/v1/Event',
    ]);
    expect(snapshot.composites).toEqual([GIANT]);
    expect(snapshot.objects).toEqual([GIANT, SERVICE, VAULT]);
    expect(snapshot.events).toEqual([EVENT]);
    expect(snapshot.unreadableIds.size).toBe(0);
    expect(snapshot.notices).toEqual([]);
  });

  it('traces a composite down to a failing composed resource with its event', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: [xrd('giant.example.net', 'Giant', 'giants')],
      'giant.example.net/v1/Giant': [GIANT],
      'apps/v1/Deployment': [],
      '/v1/Service': [SERVICE],
      'vaults.example.org/v1/Vault': [VAULT],
      '/v1/Event': [EVENT],
    });

    const snapshot = await loadSnapshot(reader);
    const trace = rollup(buildTrace(GIANT, snapshot.objects, snapshot.events, snapshot.unreadableIds));

    expect(trace.status).toBe('failing');
    expect(trace.failingLeaf).toMatchObject({ kind: 'Vault', name: 'ogre', reason: 'VaultSealed', message: 'The vault is sealed.' });
  });

  it('reports a kind the user may not list as not readable, in each namespace that references it, instead of dropping it', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: [xrd('giant.example.net', 'Giant', 'giants')],
      'giant.example.net/v1/Giant': [GIANT],
      'apps/v1/Deployment': new Error('deployments.apps is forbidden: User cannot list resource'),
    });

    const snapshot = await loadSnapshot(reader);
    const trace = rollup(buildTrace(GIANT, snapshot.objects, snapshot.events, snapshot.unreadableIds));

    expect(snapshot.notices).toEqual([
      'Could not list Deployment (apps/v1): deployments.apps is forbidden: User cannot list resource',
    ]);
    expect([...snapshot.unreadableIds]).toEqual([nodeId('apps/v1', 'Deployment', 'demo', 'secret')]);
    expect(trace.root.children.map((child) => [child.kind, child.presence])).toEqual([
      ['Service', 'missing'],
      ['Vault', 'missing'],
      ['Deployment', 'not-readable'],
    ]);
  });

  it('keeps the other composites when one composite kind cannot be listed', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: [xrd('giant.example.net', 'Giant', 'giants'), xrd('vaults.example.org', 'Vault', 'vaults')],
      'giant.example.net/v1/Giant': [GIANT],
      'vaults.example.org/v1/Vault': new Error('forbidden'),
    });

    const snapshot = await loadSnapshot(reader);

    expect(snapshot.composites).toEqual([GIANT]);
    // Once as a composite kind, and once as the kind the Giant references.
    expect(snapshot.notices).toEqual([
      'Could not list Vault (vaults.example.org/v1): forbidden',
      'Could not list Vault (vaults.example.org/v1): forbidden',
    ]);
  });

  it('returns only a notice when the definitions cannot be listed', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: new Error('forbidden'),
    });

    const snapshot = await loadSnapshot(reader);

    expect(snapshot.composites).toEqual([]);
    expect(snapshot.notices).toEqual(['Could not list CompositeResourceDefinitions: forbidden']);
  });

  it('goes on without events when they cannot be listed, saying so', async () => {
    const reader = fakeReader({
      [`${XRD.group}/${XRD.version}/${XRD.kind}`]: [xrd('giant.example.net', 'Giant', 'giants')],
      '/v1/Event': new Error('forbidden'),
    });

    const snapshot = await loadSnapshot(reader);

    expect(snapshot.events).toEqual([]);
    expect(snapshot.notices).toEqual(['Could not list events: forbidden']);
  });
});
