import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup, type RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import { diagnose, type Diagnosis, type DiagnosisContext, type Rule } from './index';
import { READINESS_RULES, circuitOpenRule, readinessNotReportedRule, staleStatusRule } from './readiness';

const FIXTURE = 'diagnose-readiness.json';
const FIXTURE_PATH = join(import.meta.dirname, '../../fixtures/', FIXTURE);

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;
}

const fixture = loadFixture();

/** Every object of the fixture as the root of its own trace, by `metadata.name`, rolled up as the trace view does. */
const roots: Record<string, RolledUpNode> = Object.fromEntries(
  fixture.objects.map((object) => [object.metadata.name, rollup(buildTrace(object, fixture.objects, fixture.events)).root])
);

/** The context of a diagnosis: every object of the fixture is related, the node's own object among them. */
const ctx: DiagnosisContext = { relatedObjects: fixture.objects };

function codesOf(rule: Rule, node: RolledUpNode, context: DiagnosisContext = ctx): string[] {
  return rule(node, context).map((diagnosis) => diagnosis.code);
}

function named(name: string): RolledUpNode {
  const node = roots[name];
  if (!node) {
    throw new Error(`${FIXTURE} has no object named ${name}`);
  }
  return node;
}

function objectNamed(name: string): K8sObject {
  const object = fixture.objects.find((candidate) => candidate.metadata.name === name);
  if (!object) {
    throw new Error(`${FIXTURE} has no object named ${name}`);
  }
  return object;
}

/** The object with the conditions of `object`, where the condition of `type` is replaced by `patch` merged into it. */
function withCondition(object: K8sObject, type: string, patch: Partial<K8sCondition>): K8sObject {
  return { ...object, status: { conditions: object.status?.conditions?.map((condition) => (condition.type === type ? { ...condition, ...patch } : condition)) } };
}

describe('readiness rules', () => {
  it('ships a fixture under 3 KiB', () => {
    expect(statSync(FIXTURE_PATH).size).toBeLessThan(3 * 1024);
  });

  describe('fixture cases', () => {
    it.each<[string, string, Rule, string, boolean]>([
      // ReadinessNotReported
      ['fires for a composite that lists a Ready composed resource as unready', 'listed-ready', readinessNotReportedRule, 'ReadinessNotReported', true],
      ['stays silent when the composed resource the composite lists is not Ready', 'stale', readinessNotReportedRule, 'ReadinessNotReported', false],
      ['stays silent for a Ready composed resource', 'configmap', readinessNotReportedRule, 'ReadinessNotReported', false],
      ['stays silent for a failing composed resource that lists no resource', 'cm-broken', readinessNotReportedRule, 'ReadinessNotReported', false],
      // StaleStatus
      ['fires for a composite whose Ready condition observed an earlier generation', 'stale', staleStatusRule, 'StaleStatus', true],
      ['stays silent when every condition observed the current generation', 'listed-ready', staleStatusRule, 'StaleStatus', false],
      ['stays silent for a Ready composed resource', 'configmap', staleStatusRule, 'StaleStatus', false],
      // CircuitOpen
      ['fires for Responsive=False with reason WatchCircuitOpen', 'db-noisy', circuitOpenRule, 'CircuitOpen', true],
      ['stays silent for Responsive=True', 'db-quiet', circuitOpenRule, 'CircuitOpen', false],
      ['stays silent without a Responsive condition', 'configmap', circuitOpenRule, 'CircuitOpen', false],
    ])('%s (%s of fixtures/%s)', (description, root, rule, code, fires) => {
      expect(codesOf(rule, named(root)), description).toEqual(fires ? [code] : []);
    });

    it('finds exactly one finding in each root of the fixture with all three rules', () => {
      const codes = Object.fromEntries(Object.entries(roots).map(([name, root]) => [name, diagnose(root, READINESS_RULES, ctx).map((d) => d.code)]));

      expect(codes).toEqual({
        'listed-ready': ['ReadinessNotReported'],
        configmap: [],
        'cm-broken': [],
        stale: ['StaleStatus'],
        'db-noisy': ['CircuitOpen'],
        'db-quiet': [],
      });
    });

    it.each<[string, Rule, string, Diagnosis['severity'], string, string[]]>([
      [
        'listed-ready',
        readinessNotReportedRule,
        'ReadinessNotReported',
        'warn',
        'ConfigMap/configmap',
        ['Unready resources: configmap', 'Status of ConfigMap/configmap: Ready', 'function-auto-ready', 'READY_TRUE'],
      ],
      [
        'stale',
        staleStatusRule,
        'StaleStatus',
        'warn',
        'App/stale',
        ['Generation: 3', 'Observed generation: 2 (Ready)', 'The trace marks this resource stale'],
      ],
      [
        'db-noisy',
        circuitOpenRule,
        'CircuitOpen',
        'error',
        'Database/db-noisy',
        [
          'Condition: Responsive=False',
          'Reason: WatchCircuitOpen',
          'Message: Watch circuit is open: too many changes to example.org/v1 Database "db-noisy" in namespace "demo" in a short time.',
          'Noisy resource: Database/db-noisy',
        ],
      ],
    ])('names in the %s finding of %s what it is about', (root, rule, code, severity, about, texts) => {
      const [diagnosis, ...rest] = rule(named(root), ctx);

      expect(rest).toEqual([]);
      expect(diagnosis).toMatchObject({ code, severity });
      expect(`${diagnosis?.title} ${diagnosis?.detail}`).toContain(about);
      for (const text of texts) {
        expect(`${diagnosis?.detail}\n${diagnosis?.evidence.join('\n')}`).toContain(text);
      }
    });
  });

  describe('readinessNotReportedRule', () => {
    it('matches a listed resource by its name in the composition, the label on the composed resource', () => {
      const composite = objectNamed('listed-ready');
      const ready = objectNamed('configmap');
      const labelled: K8sObject = { ...ready, metadata: { ...ready.metadata, labels: { 'crossplane.io/composed-resource-name': 'settings' } } };
      const listing = withCondition(composite, 'Ready', { message: 'Unready resources: settings' });
      const root = rollup(buildTrace(listing, [listing, labelled, objectNamed('cm-broken')], [])).root;

      expect(root.children.map((child) => child.name)).toEqual(['configmap', 'cm-broken']);
      expect(codesOf(readinessNotReportedRule, root, { relatedObjects: [listing, labelled] })).toEqual(['ReadinessNotReported']);
      // Without the object that carries the label, the name in the composition matches nothing.
      expect(codesOf(readinessNotReportedRule, root, { relatedObjects: [listing] })).toEqual([]);
    });

    it('finds each listed resource that is Ready, and only when the node is Ready=False with such a message', () => {
      const node = { ...named('listed-ready'), message: 'Unready resources: configmap; configmap.' };

      expect(codesOf(readinessNotReportedRule, node)).toEqual(['ReadinessNotReported', 'ReadinessNotReported']);
      expect(codesOf(readinessNotReportedRule, { ...node, message: 'Creating resources' })).toEqual([]);
      expect(codesOf(readinessNotReportedRule, { ...node, ready: 'True' })).toEqual([]);
      expect(codesOf(readinessNotReportedRule, { ...node, ready: undefined, nodeStatus: 'Ready' })).toEqual([]);
    });

    it('stays silent for a composed resource without a Ready condition: that one is Unknown, not Ready', () => {
      const base = objectNamed('listed-ready');
      const composite: K8sObject = {
        ...withCondition(base, 'Ready', { message: 'Unready resources: service' }),
        spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'Service', name: 'service' }] } },
      };
      const service: K8sObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'service', namespace: 'demo' } };
      const root = rollup(buildTrace(composite, [composite, service], [])).root;

      expect(root.children.map((child) => [child.name, child.nodeStatus])).toEqual([['service', 'Unknown']]);
      expect(codesOf(readinessNotReportedRule, root, { relatedObjects: [composite, service] })).toEqual([]);
    });
  });

  describe('staleStatusRule', () => {
    it('fires for a condition the status model does not read, through the related object, and names the lowest observed generation', () => {
      const quiet = objectNamed('db-quiet');
      const node = named('db-quiet');
      const conditions = quiet.status?.conditions ?? [];
      const earlier: K8sObject = {
        ...quiet,
        status: { conditions: [...conditions, { type: 'Custom', status: 'True', observedGeneration: 0 }, { type: 'Other', status: 'True', observedGeneration: 1 }] },
      };

      expect(node.stale).toBe(false);
      expect(staleStatusRule(node, { relatedObjects: [earlier] })).toEqual([
        expect.objectContaining({ code: 'StaleStatus', evidence: ['Generation: 1', 'Observed generation: 0 (Custom)'] }),
      ]);
      // A condition that observed the current generation says nothing.
      expect(
        staleStatusRule(node, { relatedObjects: [{ ...quiet, status: { conditions: [...conditions, { type: 'Custom', status: 'True', observedGeneration: 1 }] } }] })
      ).toEqual([]);
    });

    it('fires for a node the rollup marked stale without a related object, naming no generation', () => {
      expect(staleStatusRule(named('stale'), {})).toEqual([
        expect.objectContaining({ code: 'StaleStatus', evidence: ['The trace marks this resource stale: a Ready or Synced condition observed an earlier generation.'] }),
      ]);
      expect(staleStatusRule(named('stale'), { relatedObjects: [] })).toEqual(staleStatusRule(named('stale'), {}));
    });

    it('stays silent for a related object with a generation but no condition that observed an earlier one', () => {
      const bare: K8sObject = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'configmap', namespace: 'demo', generation: 7 } };

      expect(staleStatusRule(named('configmap'), { relatedObjects: [bare] })).toEqual([]);
    });
  });

  describe('circuitOpenRule', () => {
    it('falls back to the node’s own reason and message when no related object carries the condition', () => {
      const node = { ...named('db-noisy'), reason: 'WatchCircuitOpen', message: 'Too many changes to Database/db-legacy.' };

      expect(circuitOpenRule({ ...node, reason: 'Watching' }, {})).toEqual([]);
      expect(circuitOpenRule(node, {})).toEqual([
        expect.objectContaining({ code: 'CircuitOpen', severity: 'error', evidence: expect.arrayContaining(['Noisy resource: Database/db-legacy']) }),
      ]);
    });

    it.each<[string, string]>([
      ['Watch circuit is open: too many changes to example.org/v1 Database "db" in namespace "demo".', 'Database/db'],
      ['Watch circuit is open: too many changes to Database "db".', 'Database/db'],
      ['Watch circuit is open for Database.example.org/db.', 'Database/db'],
      ['Watch circuit is open for Database/db.', 'Database/db'],
      ['Watch circuit is open for "db-884bd6c7d9".', 'db-884bd6c7d9'],
      ['Watch circuit is open: too many changes in a short time.', ''],
    ])('names the noisy resource of "%s" as "%s"', (message, expected) => {
      const [diagnosis] = circuitOpenRule(named('db-noisy'), { relatedObjects: [withCondition(objectNamed('db-noisy'), 'Responsive', { message })] });

      expect(diagnosis?.evidence).toContain(`Message: ${message}`);
      expect(diagnosis?.evidence.filter((line) => line.startsWith('Noisy resource:'))).toEqual(expected === '' ? [] : [`Noisy resource: ${expected}`]);
      if (expected !== '') {
        expect(diagnosis?.detail).toContain(`(the noisy resource is ${expected})`);
      }
    });

    it('stays silent for Responsive=False with another reason', () => {
      const failing = withCondition(objectNamed('db-quiet'), 'Responsive', { status: 'False', reason: 'ObserveError' });

      expect(codesOf(circuitOpenRule, named('db-quiet'), { relatedObjects: [failing] })).toEqual([]);
    });
  });

  describe('READINESS_RULES', () => {
    it('is the three rules in order', () => {
      expect(READINESS_RULES).toEqual([readinessNotReportedRule, staleStatusRule, circuitOpenRule]);
    });
  });

  describe('purity', () => {
    it.each(Object.keys(roots))('does not mutate the node %s or the context, whichever rule runs', (name) => {
      const node = named(name);
      const before = JSON.stringify({ node, ctx });

      for (const rule of READINESS_RULES) {
        rule(node, ctx);
      }
      diagnose(node, READINESS_RULES, ctx);

      expect(JSON.stringify({ node, ctx })).toBe(before);
    });

    it('returns findings whose evidence a caller may change without touching the node or its object', () => {
      const [diagnosis] = circuitOpenRule(named('db-noisy'), ctx);
      const before = JSON.stringify(named('db-noisy'));

      diagnosis?.evidence.push('changed');

      expect(JSON.stringify(named('db-noisy'))).toBe(before);
    });
  });
});
