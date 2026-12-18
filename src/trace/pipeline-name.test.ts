import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from './build';
import { PIPELINE_RESOURCE_NAME_ANNOTATION, getPipelineResourceName } from './pipeline-name';
import type { K8sEvent, K8sObject, TraceNode } from './types';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures', file), 'utf8')) as Fixture;
}

const PIPELINE_NAME = 'storage-bucket';

/** The Deployment of the healthy fixture, stamped with a pipeline resource name; the fixture itself is left as it is. */
function stampedDeployment(): K8sObject {
  const deployment = loadFixture('healthy.json').objects.find((object) => object.kind === 'Deployment');
  if (!deployment) {
    throw new Error('fixtures/healthy.json has no Deployment');
  }
  return {
    ...deployment,
    metadata: {
      ...deployment.metadata,
      annotations: { ...deployment.metadata.annotations, [PIPELINE_RESOURCE_NAME_ANNOTATION]: PIPELINE_NAME },
    },
  };
}

/** The Deployment child of a trace of `deployment` and the healthy fixture's other objects. */
function tracedDeployment(deployment: K8sObject): TraceNode {
  const fixture = loadFixture('healthy.json');
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error('fixtures/healthy.json has no composite resource');
  }
  const objects = fixture.objects.map((object) => (object.kind === 'Deployment' ? deployment : object));
  const trace = buildTrace(root, objects, fixture.events);
  const child = trace.children.find((candidate) => candidate.kind === 'Deployment');
  if (!child) {
    throw new Error('the trace has no Deployment child');
  }
  return child;
}

describe('getPipelineResourceName', () => {
  it('names the annotation the Composition pipeline stamps on a composed resource', () => {
    expect(PIPELINE_RESOURCE_NAME_ANNOTATION).toBe('crossplane.io/composition-resource-name');
  });

  it('returns the pipeline resource name of a composed object', () => {
    expect(getPipelineResourceName(stampedDeployment())).toBe(PIPELINE_NAME);
  });

  it('returns the pipeline resource name of a composed node, read from its object', () => {
    const node = tracedDeployment(stampedDeployment());

    expect(node.presence).toBe('present');
    expect(getPipelineResourceName(node)).toBe(PIPELINE_NAME);
  });

  it('trims the annotation value', () => {
    const object = stampedDeployment();
    object.metadata.annotations = { [PIPELINE_RESOURCE_NAME_ANNOTATION]: `  ${PIPELINE_NAME} \n` };

    expect(getPipelineResourceName(object)).toBe(PIPELINE_NAME);
  });

  it('returns undefined for an object without the annotation', () => {
    const fixture = loadFixture('healthy.json');
    for (const object of fixture.objects) {
      expect(getPipelineResourceName(object)).toBeUndefined();
    }
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])('returns undefined for a %s annotation value', (_, value) => {
    const object = stampedDeployment();
    object.metadata.annotations = { [PIPELINE_RESOURCE_NAME_ANNOTATION]: value };

    expect(getPipelineResourceName(object)).toBeUndefined();
    expect(getPipelineResourceName(tracedDeployment(object))).toBeUndefined();
  });

  it('returns undefined for a node whose object is missing or not readable', () => {
    const fixture = loadFixture('missing-ref.json');
    const root = fixture.objects.find((object) => object.kind === 'App');
    if (!root) {
      throw new Error('fixtures/missing-ref.json has no composite resource');
    }
    const trace = buildTrace(root, fixture.objects, fixture.events);
    const missing = trace.children.find((child) => child.presence === 'missing');
    expect(missing).toBeDefined();
    expect(getPipelineResourceName(missing!)).toBeUndefined();

    const forbidden = tracedDeployment(stampedDeployment());
    const unreadable: TraceNode = { ...forbidden, presence: 'not-readable', object: undefined };
    expect(getPipelineResourceName(unreadable)).toBeUndefined();
  });

  it('does not mutate its argument', () => {
    const object = stampedDeployment();
    const node = tracedDeployment(object);
    const before = JSON.stringify({ object, node });

    getPipelineResourceName(object);
    getPipelineResourceName(node);

    expect(JSON.stringify({ object, node })).toBe(before);
  });
});
