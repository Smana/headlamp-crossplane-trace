import { describe, expect, it } from 'vitest';
import { nodeId } from '../trace/build';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { ClusterReader } from './headlamp';
import { loadTrace, traceTarget } from './trace-loader';

const ROOT: K8sObject = {
  apiVersion: 'toys.example.org/v1',
  kind: 'Toy',
  metadata: { name: 'box', namespace: 'demo', uid: 'toy-uid' },
  spec: {
    crossplane: {
      resourceRefs: [
        { apiVersion: 'v1', kind: 'Service', name: 'box' },
        { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'box' },
      ],
    },
  },
  status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Creating' }] },
};
const SERVICE: K8sObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'box', namespace: 'demo' } };
const VAULT: K8sObject = {
  apiVersion: 'vaults.example.org/v1',
  kind: 'Vault',
  metadata: { name: 'box', namespace: 'demo' },
  spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'Secret', name: 'box' }] } },
  status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Locked' }] },
};
const SECRET: K8sObject = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'box', namespace: 'demo' } };
const EVENT: K8sEvent = {
  apiVersion: 'v1',
  kind: 'Event',
  metadata: { name: 'box.abc', namespace: 'demo' },
  involvedObject: { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'box', namespace: 'demo' },
  type: 'Warning',
  reason: 'VaultSealed',
  message: 'The vault is sealed.',
};

/** A reader that answers `list` and `get` from callbacks keyed by `group/version/kind`, and records the requests. */
function fakeReader(
  lists: Record<string, K8sObject[] | Error>,
  get: () => Promise<K8sObject> = async () => ROOT
): ClusterReader & { requests: string[] } {
  const requests: string[] = [];
  const key = (group: string, version: string, kind: string) => `${group === '' ? '' : `${group}/`}${version}/${kind}`;
  const answer = (entry: K8sObject[] | Error | undefined): Promise<K8sObject[]> =>
    entry instanceof Error ? Promise.reject(entry) : Promise.resolve(entry ?? []);
  return {
    requests,
    list(group, version, kind, namespace) {
      requests.push(`list ${key(group, version, kind)}${namespace === undefined ? '' : ` ${namespace}`}`);
      return answer(lists[key(group, version, kind)]);
    },
    async get(group, version, kind, namespace, name) {
      requests.push(`get ${key(group, version, kind)} ${namespace} ${name}`);
      return get();
    },
  };
}

const TARGET = { group: 'toys.example.org', version: 'v1', kind: 'Toy', namespace: 'demo', name: 'box' };

describe('traceTarget', () => {
  it('is the route parameters when they all name a resource, and null otherwise', () => {
    expect(traceTarget({ group: 'g', version: 'v1', kind: 'Toy', namespace: 'demo', name: 'box' })).toEqual({
      group: 'g',
      version: 'v1',
      kind: 'Toy',
      namespace: 'demo',
      name: 'box',
    });
    expect(traceTarget(undefined)).toBeNull();
    expect(traceTarget({})).toBeNull();
    expect(traceTarget({ ...TARGET, name: '' })).toBeNull();
  });
});

describe('loadTrace', () => {
  it('reads the composite, lists every referenced kind once down the tree, and lists the events', async () => {
    const reader = fakeReader({ 'v1/Service': [SERVICE], 'vaults.example.org/v1/Vault': [VAULT], 'v1/Secret': [SECRET], 'v1/Event': [EVENT] });
    const loaded = await loadTrace(reader, TARGET);

    expect(reader.requests).toEqual([
      'get toys.example.org/v1/Toy demo box',
      'list v1/Service demo',
      'list vaults.example.org/v1/Vault demo',
      'list v1/Secret demo',
      'list v1/Event demo',
    ]);
    expect(loaded.state).toBe('trace');
    if (loaded.state !== 'trace') {
      return;
    }
    const { trace } = loaded;
    expect(loaded.notices).toEqual([]);
    expect(trace.root.children.map((child) => child.kind)).toEqual(['Service', 'Vault']);
    expect(trace.root.children[1].children.map((child) => child.id)).toEqual([nodeId('v1', 'Secret', 'demo', 'box')]);
    expect(trace.failingLeaf).toMatchObject({ kind: 'Vault', name: 'box', reason: 'VaultSealed', message: 'The vault is sealed.' });
    expect(trace.failingPath).toEqual([trace.root.id, trace.root.children[1].id]);
  });

  it('lists a kind cluster-wide when it has no namespaced list, as a cluster-scoped kind does not', async () => {
    const calls: string[] = [];
    const reader = fakeReader({});
    reader.list = (_group, _version, kind, namespace) => {
      calls.push(`${kind} ${namespace ?? 'cluster'}`);
      return namespace === undefined ? Promise.resolve([SERVICE, VAULT]) : Promise.reject(new Error('404 not found'));
    };
    const loaded = await loadTrace(reader, TARGET);

    expect(calls.slice(0, 2)).toEqual(['Service demo', 'Service cluster']);
    expect(loaded.state).toBe('trace');
  });

  it('reports a kind it may not list (403) as not readable, not missing, and keeps the rest of the trace', async () => {
    const reader = fakeReader({ 'v1/Service': [SERVICE], 'vaults.example.org/v1/Vault': new Error('vaults.example.org is forbidden') });
    const loaded = await loadTrace(reader, TARGET);

    expect(reader.requests).not.toContain('list v1/Secret demo');
    expect(loaded.state).toBe('trace');
    if (loaded.state !== 'trace') {
      return;
    }
    const vault = loaded.trace.root.children[1];
    expect(vault).toMatchObject({ kind: 'Vault', presence: 'not-readable', status: 'not-readable', reason: 'NotReadable' });
    expect(loaded.notices).toEqual(['Could not list Vault (vaults.example.org/v1/Vault): vaults.example.org is forbidden']);
    expect(loaded.trace.root.children[0]).toMatchObject({ kind: 'Service', presence: 'present', status: 'ready' });
  });

  it('keeps the trace when events cannot be listed, with a notice', async () => {
    const reader = fakeReader({ 'v1/Service': [SERVICE], 'v1/Event': new Error('events is forbidden') });
    const loaded = await loadTrace(reader, TARGET);

    expect(loaded.state).toBe('trace');
    if (loaded.state !== 'trace') {
      return;
    }
    expect(loaded.trace.root.children[0]).toMatchObject({ kind: 'Service', presence: 'present' });
    expect(loaded.trace.root.children[1].presence).toBe('missing');
    expect(loaded.notices).toEqual(['Could not list events: events is forbidden']);
  });

  it('answers not-found when the API answers 404 for the composite resource itself', async () => {
    const reader = fakeReader({}, async () => {
      throw { status: 404, message: 'toys.example.org "box" not found' };
    });
    expect(await loadTrace(reader, TARGET)).toEqual({ state: 'not-found', target: TARGET });
  });

  it('answers an error, with the API reason, when the composite resource may not be read', async () => {
    const reader = fakeReader({}, async () => {
      throw new Error('toys.example.org is forbidden');
    });
    const loaded = await loadTrace(reader, TARGET);
    expect(loaded).toEqual({
      state: 'error',
      target: TARGET,
      message: 'Could not read Toy box in namespace demo: toys.example.org is forbidden',
    });
  });
});
