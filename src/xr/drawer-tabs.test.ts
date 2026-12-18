import { describe, expect, it } from 'vitest';
import { buildNodeCommands, extractPipelineSummary, formatNodeYaml, functionHealth, packageOf, parseImageReference, yamlFileNameOf, yamlScalar, type ClusterObject } from './drawer-tabs';

/** A deployment as the API server returns it, with the `managedFields` it adds. */
const deployment: ClusterObject = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'demo-app',
    namespace: 'demo',
    uid: '6d3a5e0a-1b2c-4d5e-8f90-a1b2c3d4e5f6',
    creationTimestamp: '2026-12-10T13:14:15Z',
    generation: 4,
    labels: { 'crossplane.io/composite': 'demo-app' },
    annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"spec":{"replicas":3}}' },
    managedFields: [
      { manager: 'kubectl-client-side-apply', operation: 'Update', apiVersion: 'apps/v1', fieldsV1: { 'f:metadata': { 'f:annotations': { '.': {}, 'f:kubectl.kubernetes.io/last-applied-configuration': {} } } } },
      ],
  },
  spec: { replicas: 3, selector: { matchLabels: { app: 'demo-app' } }, paused: false, template: { spec: { containers: [{ name: 'web', image: 'nginx:1.27' }] } } },
  status: { readyReplicas: 3, conditions: [{ type: 'Available', status: 'True' }] },
};

/** A connection secret whose payload must never reach the page. */
const secret: ClusterObject = {
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: {
    name: 'demo-secret',
    namespace: 'demo',
    uid: 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d',
    creationTimestamp: '2026-12-10T13:14:15Z',
    labels: { 'crossplane.io/composite': 'demo-app' },
    annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"password":"c3VwZXJzZWNyZXQ="}}' },
    managedFields: [{ manager: 'crossplane', operation: 'Update' }],
  },
  type: 'kubernetes.io/basic-auth',
  immutable: true,
  data: { username: 'dXNlcg==', password: 'c3VwZXJzZWNyZXQ=' },
  stringData: { token: 'plain-text-token' },
};

describe('formatNodeYaml', () => {
  it('writes the object as YAML without metadata.managedFields, in the order of its keys', () => {
    const yaml = formatNodeYaml(deployment);

    expect(yaml).toBe(
      [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: demo-app',
        '  namespace: demo',
        '  uid: 6d3a5e0a-1b2c-4d5e-8f90-a1b2c3d4e5f6',
        "  creationTimestamp: '2026-12-10T13:14:15Z'",
        '  generation: 4',
        '  labels:',
        '    crossplane.io/composite: demo-app',
        '  annotations:',
        "    kubectl.kubernetes.io/last-applied-configuration: '{\"spec\":{\"replicas\":3}}'",
        'spec:',
        '  replicas: 3',
        '  selector:',
        '    matchLabels:',
        '      app: demo-app',
        '  paused: false',
        '  template:',
        '    spec:',
        '      containers:',
        '        - name: web',
        '          image: nginx:1.27',
        'status:',
        '  readyReplicas: 3',
        '  conditions:',
        '    - type: Available',
        "      status: 'True'",
        '',
      ].join('\n'),
    );
    expect(yaml).not.toContain('managedFields');
    expect(yaml).not.toContain('crossplane.io/paused');
  });

  it('shows a Secret as its identity and type only: no data, no stringData, no annotations, no managedFields', () => {
    const yaml = formatNodeYaml(secret);

    expect(yaml).toBe(
      [
        'apiVersion: v1',
        'kind: Secret',
        'metadata:',
        '  name: demo-secret',
        '  namespace: demo',
        '  uid: a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d',
        "  creationTimestamp: '2026-12-10T13:14:15Z'",
        '  labels:',
        '    crossplane.io/composite: demo-app',
        'type: kubernetes.io/basic-auth',
        '',
      ].join('\n'),
    );
    // Neither the keys nor the values of the payload, nor the annotation that repeats it.
    expect(yaml).not.toMatch(/^\s*(data|stringData|immutable|annotations|managedFields):/m);
    expect(yaml).not.toContain('dXNlcg==');
    expect(yaml).not.toContain('c3VwZXJzZWNyZXQ=');
    expect(yaml).not.toContain('plain-text-token');
    expect(yaml).not.toContain('last-applied');
    expect(yaml).not.toMatch(/^data:/m);
  });

  it('recognises a Secret by its kind alone, whatever else it is typed as', () => {
    const yaml = formatNodeYaml({ kind: 'Secret', data: { key: 'dmFsdWU=' }, stringData: { key: 'value' }, type: 'Opaque' });
    expect(yaml).not.toContain('dmFsdWU=');
    expect(yaml).not.toContain('value');
    expect(yaml).not.toMatch(/^(data|stringData):/m);
    expect(yaml).toContain('type: Opaque');
  });

  it('writes nulls, booleans, numbers, empty mappings and empty sequences', () => {
    expect(formatNodeYaml({ a: null, b: true, c: false, d: 0, e: -1.5, f: [], g: {}, h: { i: [[]] } })).toBe(
      ['a: null', 'b: true', 'c: false', 'd: 0', 'e: -1.5', 'f: []', 'g: {}', 'h:', '  i:', '    - []', ''].join('\n'),
    );
  });

  it('leaves out a key whose value is undefined, as JSON would', () => {
    expect(formatNodeYaml({ a: undefined, b: 'kept' })).toBe('b: kept\n');
  });

  it('gives an empty object an empty document', () => {
    expect(formatNodeYaml({})).toBe('{}\n');
  });

  it('does not modify the object it formats', () => {
    for (const object of [deployment, secret]) {
      const before = JSON.stringify(object);
      formatNodeYaml(object);
      expect(JSON.stringify(object)).toBe(before);
    }
    expect((deployment.metadata as { managedFields: unknown[] }).managedFields).toHaveLength(1);
    expect((secret.data as Record<string, string>).password).toBe('c3VwZXJzZWNyZXQ=');
  });
});

describe('yamlScalar', () => {
  it.each([
    ['a plain string', 'demo-app', 'demo-app'],
    ['a version-like string', 'nginx:1.27', 'nginx:1.27'],
    ['an empty string', '', "''"],
    ['a string with leading or trailing spaces', ' padded ', "' padded '"],
    ['a key-like string', 'key: value', "'key: value'"],
    ['a base-sixty number', '1:30', "'1:30'"],
    ['a string ending with a colon', 'end:', "'end:'"],
    ['a comment', 'a # b', "'a # b'"],
    ['a boolean', 'True', "'True'"],
    ['a YAML 1.1 boolean', 'yes', "'yes'"],
    ['null', 'null', "'null'"],
    ['a number', '3', "'3'"],
    ['a float', '-1.5e3', "'-1.5e3'"],
    ['a timestamp', '2026-12-10T13:14:15Z', "'2026-12-10T13:14:15Z'"],
    ['a date', '2026-12-10', "'2026-12-10'"],
    ['a boolean as Kubernetes spells it', 'True', "'True'"],
    ['a digest', 'sha256:9ab2bcf', 'sha256:9ab2bcf'],
    ['a string that starts with an indicator', '- item', "'- item'"],
    ['a string that starts with a quote', "'quoted'", "'''quoted'''"],
    ['a string with a single quote in the middle', "it's", "it's"],
    ['a string with a single quote at the start', "'it's'", "'''it''s'''"],
    ['a multiline string', 'line one\nline two', '"line one\\nline two"'],
    ['a tab', 'a\tb', '"a\\tb"'],
  ])('writes %s as %s', (_case, value, expected) => {
    expect(yamlScalar(value)).toBe(expected);
  });
});

describe('yamlFileNameOf', () => {
  it.each([
    ['a namespaced object', deployment, 'deployment.demo.demo-app.yaml'],
    ['a cluster-scoped object', { kind: 'Namespace', metadata: { name: 'demo' } }, 'namespace.demo.yaml'],
    ['a secret', secret, 'secret.demo.demo-secret.yaml'],
  ])('names the file of %s', (_case, object, name) => {
    expect(yamlFileNameOf(object)).toBe(name);
  });
});

describe('parseImageReference', () => {
  it.each([
    ['a tagged image', 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.5.0', { version: 'v0.5.0' }],
    ['a digest', 'xpkg.upbound.io/upbound/function-environment-configs@sha256:9ab2bcf6a0a0e6a1e2b0b0f1b9c9e0f3a1b2c3d4e5f60718293a4b5c6d7e8f90', { digest: 'sha256:9ab2bcf6a0a0e6a1e2b0b0f1b9c9e0f3a1b2c3d4e5f60718293a4b5c6d7e8f90' }],
    ['a tag and a digest', 'function-go-templating:v0.5.0@sha256:abc', { version: 'v0.5.0', digest: 'sha256:abc' }],
    ['a registry with a port', 'localhost:5000/function-patch-and-transform:v0.5.0', { version: 'v0.5.0' }],
    ['an image without a tag', 'xpkg.upbound.io/upbound/function-patch-and-transform', {}],
  ])('reads the version and digest of %s', (_case, image, expected) => {
    expect(parseImageReference(image)).toEqual(expected);
  });
});

/** A Namespaced composite pinned to a revision. */
const composite: ClusterObject = {
  apiVersion: 'platform.example.io/v1',
  kind: 'Platform',
  metadata: { name: 'demo-app', namespace: 'demo' },
  spec: {
    crossplane: {
      compositionRef: { name: 'platform-cluster' },
      compositionRevisionRef: { name: 'platform-cluster-9ab2bcf' },
      compositionUpdatePolicy: 'Manual',
      resourceRefs: [],
    },
  },
};

/** The revision the composite is pinned to. */
const revision: ClusterObject = {
  apiVersion: 'apiextensions.crossplane.io/v1',
  kind: 'CompositionRevision',
  metadata: { name: 'platform-cluster-9ab2bcf' },
  spec: {
    revision: 7,
    pipeline: [
      { functionRef: { name: 'patch-parameters', kind: 'ContainerFunction' } },
      { step: { name: 'inline-echo', image: 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.4.0' } },
      { functionRef: { name: 'create-buckets', kind: 'ContainerFunction' }, input: { apiVersion: 'example.org/v1', kind: 'Bucket' } },
      { functionRef: { name: 'unresolved-function', kind: 'ContainerFunction' } },
      { step: 'patch-parameters' },
    ],
  },
};

/** The composition functions the revision's steps name, as `pkg.crossplane.io/v1` writes them. */
const functions: ClusterObject[] = [
  {
    apiVersion: 'pkg.crossplane.io/v1',
    kind: 'Function',
    metadata: { name: 'patch-parameters' },
    spec: { package: 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.5.0' },
    status: { currentIdentifier: 'sha256:9ab2bcf', resolvedPackage: 'xpkg.upbound.io/upbound/function-patch-and-transform@sha256:9ab2bcf', conditions: [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'True' }] },
  },
  {
    apiVersion: 'pkg.crossplane.io/v1',
    kind: 'Function',
    metadata: { name: 'create-buckets' },
    spec: { package: 'xpkg.upbound.io/upbound/function-go-templating:v0.5.0@sha256:1c2d3e' },
    status: { conditions: [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'False', reason: 'Unhealthy', message: 'exit code 1' }] },
  },
  {
    apiVersion: 'pkg.crossplane.io/v1',
    kind: 'Function',
    metadata: { name: 'not-installed' },
    spec: { package: 'xpkg.upbound.io/upbound/function-environment-configs:v0.5.0' },
    status: { conditions: [{ type: 'Installed', status: 'False', reason: 'PullFailed', message: 'manifest unknown' }] },
  },
];

describe('extractPipelineSummary', () => {
  it('reads the composition, the pinned revision and the update policy from the composite', () => {
    const summary = extractPipelineSummary(composite, revision, functions);

    expect(summary.composition).toBe('platform-cluster');
    expect(summary.revisionName).toBe('platform-cluster-9ab2bcf');
    expect(summary.revisionNumber).toBe(7);
    expect(summary.compositionUpdatePolicy).toBe('Manual');
  });

  it('gives each step its function, the version or digest of the function package, and the health of the function', () => {
    expect(extractPipelineSummary(composite, revision, functions).steps).toEqual([
      { name: 'patch-parameters', functionName: 'patch-parameters', version: 'v0.5.0', digest: 'sha256:9ab2bcf', health: 'healthy' },
      { name: 'inline-echo', version: 'v0.4.0', health: 'unknown' },
      { name: 'create-buckets', functionName: 'create-buckets', version: 'v0.5.0', digest: 'sha256:1c2d3e', health: 'unhealthy' },
      { name: 'unresolved-function', health: 'unknown' },
      { name: 'patch-parameters', functionName: 'patch-parameters', version: 'v0.5.0', digest: 'sha256:9ab2bcf', health: 'healthy' },
    ]);
  });

  it('finds the function of a step by the name its functionRef carries as well as by its step', () => {
    const [byRef, , failing, missing, byStep] = extractPipelineSummary(composite, revision, functions).steps;
    expect(byRef).toEqual(byStep);
    expect(failing).toMatchObject({ functionName: 'create-buckets', health: 'unhealthy' });
    expect(missing).toEqual({ name: 'unresolved-function', health: 'unknown' });
  });

  it('reports a function whose package is not installed as unhealthy', () => {
    const [, , , installed] = extractPipelineSummary(composite, revision, [...functions.slice(0, 2), { ...functions[2], metadata: { name: 'unresolved-function' } }]).steps;
    expect(installed).toEqual({ name: 'unresolved-function', functionName: 'unresolved-function', version: 'v0.5.0', health: 'unhealthy' });
  });

  it('names the revision the composite was last reconciled with when it follows the latest one', () => {
    const automatic: ClusterObject = {
      ...composite,
      spec: { crossplane: { compositionRef: { name: 'platform-cluster' }, resourceRefs: [] } },
    };
    const summary = extractPipelineSummary(automatic, { ...revision, metadata: { name: 'platform-cluster-latest' } }, []);

    expect(summary).toEqual({ composition: 'platform-cluster', revisionName: 'platform-cluster-latest', revisionNumber: 7, steps: expect.any(Array) });
    expect(summary.steps.map((step) => step.name)).toEqual(['patch-parameters', 'inline-echo', 'create-buckets', 'unresolved-function', 'patch-parameters']);
    // Without the functions' objects, only a step declared inline still says what it runs.
    expect(summary.steps.map((step) => [step.health, step.version ?? null])).toEqual([
      ['unknown', null],
      ['unknown', 'v0.4.0'],
      ['unknown', null],
      ['unknown', null],
      ['unknown', null],
    ]);
  });

  it('leaves out what a missing revision or composite would have filled in', () => {
    expect(extractPipelineSummary({ kind: 'Platform', metadata: { name: 'demo-app' } }, undefined)).toEqual({ steps: [] });
    expect(extractPipelineSummary(composite, undefined).steps).toEqual([]);
    expect(extractPipelineSummary(composite, { kind: 'CompositionRevision', metadata: { name: 'r' } })).toEqual({ composition: 'platform-cluster', revisionName: 'platform-cluster-9ab2bcf', compositionUpdatePolicy: 'Manual', steps: [] });
  });

  it('does not modify the composite, the revision or the functions it reads', () => {
    const before = JSON.stringify([composite, revision, functions]);
    extractPipelineSummary(composite, revision, functions);
    expect(JSON.stringify([composite, revision, functions])).toBe(before);
  });
});

describe('functionHealth', () => {
  it('is unknown without a function or without conditions', () => {
    expect(functionHealth(undefined)).toBe('unknown');
    expect(functionHealth({ kind: 'Function' })).toBe('unknown');
    expect(functionHealth({ status: { conditions: [{ type: 'Synced', status: 'True' }] } })).toBe('unknown');
    expect(functionHealth(functions[2])).toBe('unhealthy');
  });

  it.each([
    ['healthy', 'a function whose Healthy condition is True', [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'True' }]],
    ['unhealthy', 'a function whose Healthy condition is False', [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'False' }]],
    ['unhealthy', 'a function whose Installed condition is False', [{ type: 'Installed', status: 'False' }, { type: 'Healthy', status: 'Unknown' }]],
    ['unknown', 'a function whose Healthy condition is Unknown', [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'Unknown' }]],
    ['healthy', 'a function with only a Ready condition True', [{ type: 'Ready', status: 'True' }]],
    ['unhealthy', 'a function with a Ready condition False', [{ type: 'Ready', status: 'False' }]],
  ])('is %s for %s', (health, _case, conditions) => {
    expect(functionHealth({ kind: 'Function', status: { conditions } })).toBe(health);
  });
});

describe('packageOf', () => {
  it('reads the version from spec.package and the digest from status.resolvedPackage', () => {
    expect(packageOf(functions[0])).toEqual({ version: 'v0.5.0', digest: 'sha256:9ab2bcf' });
  });

  it('reads the version and the digest of spec.package when the function has no status', () => {
    expect(packageOf({ kind: 'Function', spec: { package: 'xpkg.upbound.io/upbound/function-go-templating:v0.5.0@sha256:1c2d3e' } })).toEqual({ version: 'v0.5.0', digest: 'sha256:1c2d3e' });
  });

  it('falls back to status.currentIdentifier for the digest', () => {
    expect(packageOf({ kind: 'Function', spec: { package: 'xpkg.upbound.io/upbound/function-environment-configs:v0.5.0' }, status: { currentIdentifier: 'sha256:feed' } })).toEqual({ version: 'v0.5.0', digest: 'sha256:feed' });
    expect(packageOf({ kind: 'Function', status: { currentIdentifier: 'not-a-digest' } })).toEqual({});
  });

  it('reports the resolved package when it differs from the requested one', () => {
    expect(packageOf({ kind: 'Function', spec: { package: 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.6.0' }, status: { resolvedPackage: 'xpkg.upbound.io/upbound/function-patch-and-transform@sha256:old' } })).toEqual({ version: 'v0.6.0', digest: 'sha256:old' });
  });
});

describe('buildNodeCommands', () => {
  it('gives a Namespaced composite its three commands with its namespace', () => {
    expect(buildNodeCommands({ kind: 'Platform', name: 'demo-app', namespace: 'demo', composite: true })).toEqual({
      trace: 'crossplane resource trace Platform/demo-app -n demo',
      describe: 'kubectl describe Platform demo-app -n demo',
      get: 'kubectl get Platform demo-app -n demo -o yaml',
    });
  });

  it('gives a Cluster composite its three commands without a namespace', () => {
    expect(buildNodeCommands({ kind: 'ClusterPlatform', name: 'demo-app', namespace: '', composite: true })).toEqual({
      trace: 'crossplane resource trace ClusterPlatform/demo-app',
      describe: 'kubectl describe ClusterPlatform demo-app',
      get: 'kubectl get ClusterPlatform demo-app -o yaml',
    });
    expect(buildNodeCommands({ kind: 'ClusterPlatform', name: 'demo-app', composite: true })).toEqual(buildNodeCommands({ kind: 'ClusterPlatform', name: 'demo-app', namespace: '', composite: true }));
  });

  it('gives a composed resource the kubectl commands only: the Crossplane CLI traces composites', () => {
    expect(buildNodeCommands({ kind: 'Deployment', name: 'demo-app', namespace: 'demo' })).toEqual({
      describe: 'kubectl describe Deployment demo-app -n demo',
      get: 'kubectl get Deployment demo-app -n demo -o yaml',
    });
    expect(buildNodeCommands({ kind: 'Namespace', name: 'demo', namespace: '' })).toEqual({
      describe: 'kubectl describe Namespace demo',
      get: 'kubectl get Namespace demo -o yaml',
    });
  });

  it('leaves the node it reads alone', () => {
    const node = { kind: 'Platform', name: 'demo-app', namespace: 'demo', composite: true };
    const before = JSON.stringify(node);
    buildNodeCommands(node);
    expect(JSON.stringify(node)).toBe(before);
  });
});
