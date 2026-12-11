import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { headlampClusterReader, type ClusterReader, type HeadlampApiProxy } from './headlamp';
import { loadSnapshot, XRD_GROUP, XRD_KIND, XRD_VERSIONS } from './loader';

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
