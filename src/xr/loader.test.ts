import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { headlampClusterReader, type ClusterReader, type HeadlampApiProxy } from './headlamp';
import { compositeRows, loadSnapshot, XRD_GROUP, XRD_KIND, XRD_VERSIONS } from './loader';

/** The reader key of the definitions list under one version of `XRD_GROUP`. */
function definitions(version: string): string {
  return `${XRD_GROUP}/${version}/${XRD_KIND}`;
}

/** The only definition a Crossplane installation serves the composite kinds from. */
const XRD_V1 = definitions(XRD_VERSIONS[0]);

function xrd(group: string, kind: string, plural: string): K8sObject {
  return {
    apiVersion: `${XRD_GROUP}/v1`,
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

/** Headlamp's `ApiProxy`, answering each API path from `answers` and recording the requests. */
function fakeApiProxy(answers: Record<string, unknown>): HeadlampApiProxy & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    async request(path: string) {
      requests.push(path);
      if (!(path in answers)) {
        throw new Error(`unexpected request ${path}`);
      }
      const answer = answers[path];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
}

/**
 * What the API server answers for the definitions under `served`, the one
 * version of `XRD_GROUP` that serves them, and for the Giant's kinds: the
 * composite, and nothing of the kinds it references and of the events.
 */
function crossplaneAnswers(served: string): Record<string, unknown> {
  const discovery = (resource: string, kind: string) => ({ resources: [{ name: resource, kind }] });
  return {
    [`/apis/${XRD_GROUP}/${served}`]: discovery('compositeresourcedefinitions', XRD_KIND),
    [`/apis/${XRD_GROUP}/${served}/compositeresourcedefinitions`]: {
      items: [{ ...xrd('giant.example.net', 'Giant', 'giants'), apiVersion: `${XRD_GROUP}/${served}` }],
    },
    '/apis/giant.example.net/v1': discovery('giants', 'Giant'),
    '/apis/giant.example.net/v1/giants': { items: [GIANT] },
    '/apis/apps/v1': discovery('deployments', 'Deployment'),
    '/apis/apps/v1/deployments': { items: [] },
    '/apis/vaults.example.org/v1': discovery('vaults', 'Vault'),
    '/apis/vaults.example.org/v1/vaults': { items: [] },
    '/api/v1': { resources: [{ name: 'services', kind: 'Service' }, { name: 'events', kind: 'Event' }] },
    '/api/v1/services': { items: [] },
    '/api/v1/events': { items: [] },
  };
}

describe('loadSnapshot', () => {
  it('reads the definitions through Headlamp’s API proxy from the Crossplane group, and stops at its first version that serves them', async () => {
    const proxy = fakeApiProxy(crossplaneAnswers('v1'));

    const snapshot = await loadSnapshot(headlampClusterReader(proxy));

    expect(proxy.requests.slice(0, 3)).toEqual([
      `/apis/${XRD_GROUP}/v1`,
      `/apis/${XRD_GROUP}/v1/compositeresourcedefinitions`,
      '/apis/giant.example.net/v1',
    ]);
    expect(proxy.requests.some((path) => path.startsWith(`/apis/${XRD_GROUP}/v2`))).toBe(false);
    expect(snapshot.composites).toEqual([GIANT]);
    expect(snapshot.notices).toEqual([]);
  });

  it('reads the definitions from the next version of the Crossplane group through Headlamp’s API proxy when the first is not served', async () => {
    // The API server answers 404 to the discovery of a group version it does not serve.
    const proxy = fakeApiProxy({
      ...crossplaneAnswers('v2'),
      [`/apis/${XRD_GROUP}/v1`]: new Error('404 Not Found'),
    });

    const snapshot = await loadSnapshot(headlampClusterReader(proxy));

    expect(proxy.requests.slice(0, 4)).toEqual([
      `/apis/${XRD_GROUP}/v1`,
      `/apis/${XRD_GROUP}/v2`,
      `/apis/${XRD_GROUP}/v2/compositeresourcedefinitions`,
      '/apis/giant.example.net/v1',
    ]);
    // The Kubernetes group of a similar name serves CustomResourceDefinitions instead.
    expect(proxy.requests.some((path) => path.startsWith('/apis/apiextensions.k8s.io/'))).toBe(false);
    expect(snapshot.composites).toEqual([GIANT]);
    expect(snapshot.notices).toEqual([]);
  });

  it('discovers the composite kinds from the definitions and lists each of them and of the referenced kinds', async () => {
    const reader = fakeReader({
      [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants')],
      'giant.example.net/v1/Giant': [GIANT],
      'apps/v1/Deployment': [],
      '/v1/Service': [SERVICE],
      'vaults.example.org/v1/Vault': [VAULT],
      '/v1/Event': [EVENT],
    });

    const snapshot = await loadSnapshot(reader);

    expect(reader.requests).toEqual([
      'apiextensions.crossplane.io/v1/CompositeResourceDefinition',
      'giant.example.net/v1/Giant',
      '/v1/Service',
      'vaults.example.org/v1/Vault',
      'apps/v1/Deployment',
      '/v1/Event',
    ]);
    // The Kubernetes group of that name serves CustomResourceDefinitions, not these.
    expect(reader.requests.filter((request) => request.startsWith('apiextensions.k8s.io/'))).toEqual([]);
    expect(snapshot.composites).toEqual([GIANT]);
    expect(snapshot.objects).toEqual([GIANT, SERVICE, VAULT]);
    expect(snapshot.events).toEqual([EVENT]);
    expect(snapshot.unreadableIds.size).toBe(0);
    expect(snapshot.notices).toEqual([]);
  });

  it('lists the composites of a cluster-scoped kind next to the namespaced ones, and reports a LegacyCluster definition as skipped', async () => {
    const legacy: K8sObject = {
      ...xrd('legacy.example.net', 'LegacyGiant', 'legacygiants'),
      spec: { group: 'legacy.example.net', scope: 'LegacyCluster', names: { kind: 'LegacyGiant', plural: 'legacygiants' }, versions: [{ name: 'v1', served: true, storage: true }] },
    };
    const clusterXrd: K8sObject = {
      ...xrd('fleets.example.dev', 'Fleet', 'fleets'),
      spec: { group: 'fleets.example.dev', scope: 'Cluster', names: { kind: 'Fleet', plural: 'fleets' }, versions: [{ name: 'v1', served: true, storage: true }] },
    };
    const fleet: K8sObject = { apiVersion: 'fleets.example.dev/v1', kind: 'Fleet', metadata: { name: 'demo', uid: 'fleet-uid' } };
    const reader = fakeReader({
      [XRD_V1]: [legacy, clusterXrd, xrd('giant.example.net', 'Giant', 'giants')],
      'giant.example.net/v1/Giant': [GIANT],
      'fleets.example.dev/v1/Fleet': [fleet],
      '/v1/Event': [EVENT],
    });

    const snapshot = await loadSnapshot(reader);

    expect(reader.requests.slice(0, 3)).toEqual([
      'apiextensions.crossplane.io/v1/CompositeResourceDefinition',
      'fleets.example.dev/v1/Fleet',
      'giant.example.net/v1/Giant',
    ]);
    expect(snapshot.composites).toEqual([fleet, GIANT]);
    expect(snapshot.notices).toEqual([
      'Skipped CompositeResourceDefinition legacygiants.legacy.example.net (scope LegacyCluster, kind LegacyGiant): its composites use the classic claim flow, which is not traced.',
    ]);
  });

  it('traces a composite down to a failing composed resource with its event', async () => {
    const reader = fakeReader({
      [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants')],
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
      [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants')],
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
      [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants'), xrd('vaults.example.org', 'Vault', 'vaults')],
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

  it('falls back to the next version of the Crossplane group when the first one is not served', async () => {
    const reader = fakeReader({
      [definitions('v1')]: new Error(`The cluster does not serve a listable ${XRD_GROUP}/v1 resource for kind ${XRD_KIND}.`),
      [definitions('v2')]: [{ ...xrd('giant.example.net', 'Giant', 'giants'), apiVersion: `${XRD_GROUP}/v2` }],
      'giant.example.net/v1/Giant': [GIANT],
    });

    const snapshot = await loadSnapshot(reader);

    expect(reader.requests.slice(0, 2)).toEqual([definitions('v1'), definitions('v2')]);
    expect(snapshot.composites).toEqual([GIANT]);
    expect(snapshot.notices).toEqual([]);
  });

  it('reports one notice per version, and nothing else, when the definitions cannot be listed from any of them', async () => {
    const reader = fakeReader(Object.fromEntries(XRD_VERSIONS.map((version) => [definitions(version), new Error('forbidden')])));

    const snapshot = await loadSnapshot(reader);

    expect(reader.requests).toEqual(XRD_VERSIONS.map(definitions));
    expect(snapshot).toEqual({
      composites: [],
      objects: [],
      events: [],
      unreadableIds: new Set(),
      notices: XRD_VERSIONS.map(
        (version) => `Could not list ${XRD_KIND}s (${XRD_GROUP}/${version}): forbidden`
      ),
    });
  });

  it('goes on without events when they cannot be listed, saying so', async () => {
    const reader = fakeReader({
      [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants')],
      '/v1/Event': new Error('forbidden'),
    });

    const snapshot = await loadSnapshot(reader);

    expect(snapshot.events).toEqual([]);
    expect(snapshot.notices).toEqual(['Could not list events: forbidden']);
  });
});

/** A composite whose own object is healthy, referencing resources the list loader does not fetch. */
const SETTLED: K8sObject = {
  apiVersion: 'giant.example.net/v1',
  kind: 'Giant',
  metadata: { name: 'settled', namespace: 'demo', uid: 'settled-uid' },
  spec: {
    crossplane: {
      resourceRefs: [
        { apiVersion: 'v1', kind: 'ConfigMap', name: 'settled' },
        { apiVersion: 'apps/v1', kind: 'Deployment', name: 'settled' },
      ],
    },
  },
  status: {
    conditions: [
      { type: 'Synced', status: 'True', reason: 'ReconcileSuccess', message: 'Reconciliation succeeded' },
      { type: 'Ready', status: 'True', reason: 'Available', message: 'Resource is ready' },
    ],
  },
};

/** A composite whose own object is failing, for a reason its conditions name. */
const BROKEN: K8sObject = {
  apiVersion: 'giant.example.net/v1',
  kind: 'Giant',
  metadata: { name: 'broken', namespace: 'demo', uid: 'broken-uid' },
  spec: {
    crossplane: {
      resourceRefs: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'broken' }],
    },
  },
  status: {
    conditions: [
      { type: 'Synced', status: 'False', reason: 'ComposeError', message: 'cannot compose resources' },
      { type: 'Ready', status: 'False', reason: 'Creating', message: 'Waiting for the composed resources' },
    ],
  },
};

/** A composite whose first reconcile has not finished: `Ready` is still `Unknown`. */
const FRESH: K8sObject = {
  apiVersion: 'giant.example.net/v1',
  kind: 'Giant',
  metadata: { name: 'fresh', namespace: 'demo', uid: 'fresh-uid' },
  spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'Service', name: 'fresh' }] } },
  status: { conditions: [{ type: 'Ready', status: 'Unknown', reason: 'Creating', message: 'Waiting for the first reconcile' }] },
};

/** The Deployment `BROKEN` references, when it was fetched and is failing itself. */
const BROKEN_DEPLOYMENT: K8sObject = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'broken', namespace: 'demo', ownerReferences: [{ apiVersion: 'giant.example.net/v1', kind: 'Giant', name: 'broken', uid: 'broken-uid' }] },
  status: { conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' }] },
};

/** Lists the three composites, and nothing of the kinds they reference and of the events. */
function listReader(deployments: K8sObject[] = []): ClusterReader {
  return fakeReader({
    [XRD_V1]: [xrd('giant.example.net', 'Giant', 'giants')],
    'giant.example.net/v1/Giant': [SETTLED, BROKEN, FRESH],
    'apps/v1/Deployment': deployments,
  });
}

describe('compositeRows', () => {
  it('gives a healthy composite the status ready, although the resources it references were not fetched', async () => {
    const snapshot = await loadSnapshot(listReader());

    const rows = compositeRows(snapshot);

    expect(rows.map((row) => [row.name, row.status])).toEqual([
      ['settled', 'ready'],
      ['broken', 'failing'],
      ['fresh', 'unknown'],
    ]);
    expect(rows[0]).toEqual({
      id: nodeId('giant.example.net/v1', 'Giant', 'demo', 'settled'),
      apiVersion: 'giant.example.net/v1',
      kind: 'Giant',
      namespace: 'demo',
      name: 'settled',
      status: 'ready',
      ready: 'True',
      synced: 'True',
      failingLeaf: null,
    });
    // The same snapshot still traces the composite down to its references, for the trace page and the map.
    const trace = rollup(buildTrace(SETTLED, snapshot.objects, snapshot.events, snapshot.unreadableIds));
    expect(trace.status).toBe('missing');
    expect(trace.root.children.map((child) => child.presence)).toEqual(['missing', 'missing']);
  });

  it('gives a failing composite the reason and message of its own failing condition', async () => {
    const snapshot = await loadSnapshot(listReader());

    const [row] = compositeRows(snapshot).filter((candidate) => candidate.name === 'broken');

    expect(row).toMatchObject({
      status: 'failing',
      ready: 'False',
      synced: 'False',
      reason: 'Creating',
      message: 'Waiting for the composed resources',
    });
    expect(row.failingLeaf).toMatchObject({ kind: 'Giant', name: 'broken', status: 'failing' });
  });

  it('keeps to the composite’s own condition when a composed resource it references was fetched and is failing', async () => {
    const snapshot = await loadSnapshot(listReader([BROKEN_DEPLOYMENT]));

    const [row] = compositeRows(snapshot).filter((candidate) => candidate.name === 'broken');

    expect(row.status).toBe('failing');
    expect(row.reason).toBe('Creating');
    expect(row.failingLeaf?.kind).toBe('Giant');
  });

  it('does not mutate the snapshot', async () => {
    const snapshot = await loadSnapshot(listReader([BROKEN_DEPLOYMENT]));
    const before = JSON.stringify({ ...snapshot, unreadableIds: [...snapshot.unreadableIds] });

    compositeRows(snapshot);

    expect(JSON.stringify({ ...snapshot, unreadableIds: [...snapshot.unreadableIds] })).toBe(before);
  });

  it('gives no row while there is no snapshot', () => {
    expect(compositeRows(null)).toEqual([]);
  });
});
