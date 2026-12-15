import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { MapGraphOverview } from './overview';
import type { CrossplaneMapNode } from './source';
import { buildMapGraph } from './source';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

/** Loads a fixture the way `src/trace/rollup.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

function markupOf(file: string, unreadableIds: ReadonlySet<string> = new Set(), notices: string[] = []): string {
  const fixture = loadFixture(file);
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  const graph = buildMapGraph([rollup(buildTrace(root, fixture.objects, fixture.events, unreadableIds))]);
  return renderToStaticMarkup(<MapGraphOverview graph={graph} notices={notices} />);
}

/** The Bezier edges: the paths that start with a move to a port and continue with a curve. */
function edgePaths(markup: string): string[] {
  return [...markup.matchAll(/<path d="(M [^"]* C [^"]*)"/g)].map((match) => match[1]);
}

/** The cards of the diagram: one group per node. */
function nodeCards(markup: string): string[] {
  return markup.split('data-topology-node=').slice(1);
}

describe('MapGraphOverview', () => {
  it('counts the nodes, edges and statuses of a healthy graph', () => {
    const markup = markupOf('healthy.json');

    expect(markup).toContain('Crossplane Resource Topology');
    expect(markup).toContain('>5 nodes<');
    expect(markup).toContain('>4 edges<');
    expect(markup).toContain('>5 ready<');
    expect(markup).not.toContain('failing');
    expect(markup).not.toContain('missing');
  });

  it('shows the failing nodes with their reason and message', () => {
    const markup = markupOf('failing-managed.json');

    expect(markup).toContain('>2 failing<');
    expect(markup).toContain('>3 ready<');
    expect(markup).toContain('Deployment/demo-app');
    expect(markup).toContain('Failed: Failed to pull image');
  });

  it('shows a missing reference as not found, and the load notices', () => {
    const markup = markupOf('missing-ref.json', new Set(), ['Could not list events: forbidden']);

    expect(markup).toContain('HTTPRoute/demo-app');
    expect(markup).toContain('>1 missing<');
    expect(markup).toContain('not found');
    expect(markup).toContain('NotFound');
    expect(markup).toContain('Could not list events: forbidden');
  });

  it('shows an unreadable reference as not readable', () => {
    const markup = markupOf('missing-ref.json', new Set(['gateway.networking.k8s.io/v1/HTTPRoute/demo/demo-app']));

    expect(markup).toContain('>1 not-readable<');
    expect(markup).toContain('not readable');
    expect(markup).toContain('RBAC');
  });

  it('reads every node, edge and status for a screen reader', () => {
    const markup = markupOf('failing-managed.json');

    expect(markup).toContain('Crossplane resource topology: 5 nodes, 4 edges');
    expect(markup).toContain('aria-label="App/demo-app in demo, failing: Creating: ');
    expect(markup).toContain('aria-label="Deployment/demo-app in demo, failing: Failed: Failed to pull image');
    expect(markup).toContain('aria-label="Service/demo-app in demo, ready"');
    expect(markup).toContain('aria-label="App/demo-app to Deployment/demo-app"');
    expect(markup).toContain('aria-label="App/demo-app to Service/demo-app"');
  });
});

describe('MapGraphOverview diagram', () => {
  const files = ['healthy.json', 'failing-managed.json', 'missing-ref.json'];

  it.each(files)('draws one rounded card per node and one Bezier edge per edge in %s', (file) => {
    const markup = markupOf(file);
    const fixture = loadFixture(file);
    const root = fixture.objects.find((object) => object.kind === 'App');
    const graph = buildMapGraph([rollup(buildTrace(root!, fixture.objects, fixture.events))]);

    expect(nodeCards(markup)).toHaveLength(graph.nodes.length);
    // The card and the clip that rounds it, one per node.
    expect(markup.match(/rx="10"/g)).toHaveLength(graph.nodes.length * 2);
    expect(edgePaths(markup)).toHaveLength(graph.edges.length);
    for (const path of edgePaths(markup)) {
      expect(path).toMatch(/^M [\d.]+ [\d.]+ C [\d.]+ [\d.]+, [\d.]+ [\d.]+, [\d.]+ [\d.]+$/);
    }
  });

  it.each(files)('gives every card an accent bar, a kind, a name and a status pill in %s', (file) => {
    const markup = markupOf(file);
    const cards = nodeCards(markup);

    expect(markup.match(/width="4" height=/g)).toHaveLength(cards.length);
    expect(markup.match(/stroke="currentColor" stroke-width="1.5"/g)?.length).toBeGreaterThanOrEqual(cards.length);
    expect(markup).toMatch(/font-size:10px;font-weight:700;letter-spacing:0.08em/);
    expect(markup).toMatch(/font-size:13px;font-weight:600/);
    for (const card of cards) {
      expect(card).toContain('font-family:&quot;JetBrains Mono&quot;');
    }
  });

  it('dashes the edges that lead to a missing or unreadable node', () => {
    const missing = markupOf('missing-ref.json');
    expect(missing.match(/stroke-dasharray:5 4/g)).toHaveLength(1);
    expect(missing).toContain('stroke:#d97706;stroke-width:2;stroke-dasharray:5 4');

    const unreadable = markupOf(
      'missing-ref.json',
      new Set(['gateway.networking.k8s.io/v1/HTTPRoute/demo/demo-app']),
    );
    expect(unreadable.match(/stroke-dasharray:5 4/g)).toHaveLength(1);
    expect(unreadable).toContain('stroke:#7c3aed;stroke-width:2;stroke-dasharray:5 4');

    expect(markupOf('healthy.json')).not.toContain('stroke-dasharray');
    // The edge to the failing Deployment is rose and solid; the others are calm.
    const failing = markupOf('failing-managed.json');
    expect(failing.match(/stroke:#dc2626;stroke-width:2"/g)).toHaveLength(1);
    expect(failing.match(/stroke:#cbd5e1;stroke-width:1.5/g)).toHaveLength(3);
  });

  it('ends a failure reason that does not fit on its line in an ellipsis', () => {
    const markup = markupOf('failing-managed.json');

    expect(markup).toMatch(/>Failed: Failed to pull image [^<]*…<\/text>/);
    expect(markup).toContain('aria-label="Deployment/demo-app in demo, failing: Failed: Failed to pull image');
  });

  it('uses the sans and mono stacks, never a browser serif', () => {
    const markup = markupOf('failing-managed.json');
    const declarations = markup.replaceAll('&quot;', "'").split(';');
    const stacks = declarations
      .filter((declaration) => declaration.includes('font-family:'))
      .map((declaration) => declaration.slice(declaration.indexOf('font-family:')).replace(/".*$/, ''));

    expect(stacks.length).toBeGreaterThan(10);
    for (const stack of stacks) {
      expect(stack.endsWith('Roboto, sans-serif') || stack.endsWith('Consolas, monospace')).toBe(true);
    }
  });

  it('draws a card for a node whose object came without a kind, instead of throwing', () => {
    const fixture = loadFixture('healthy.json');
    const root = fixture.objects.find((object) => object.kind === 'App')!;
    const graph = buildMapGraph([rollup(buildTrace(root, fixture.objects, fixture.events))]);
    const service = graph.nodes.find((node) => node.kind === 'Service')!;
    // The node as a malformed object leaves it after a JSON round trip: present, without its kind.
    const malformed = JSON.parse(
      JSON.stringify(graph.nodes.map((node) => (node === service ? { ...node, kind: undefined } : node)))
    ) as CrossplaneMapNode[];

    const markup = renderToStaticMarkup(<MapGraphOverview graph={{ ...graph, nodes: malformed }} />);

    expect(markup).toContain(`data-topology-node="${service.id}"`);
    // The card is drawn with its name, an empty kind line, and a label that names it without a kind.
    expect(markup).toMatch(/letter-spacing:0\.08em;fill:#64748b[^>]*><\/text>/);
    expect(markup).toContain(`aria-label="undefined/${service.name} in ${service.namespace}, ready"`);
  });

  it('shows an empty graph without a diagram', () => {
    const markup = renderToStaticMarkup(<MapGraphOverview graph={{ nodes: [], edges: [] }} />);

    expect(markup).toContain('0 nodes');
    expect(markup).toContain('No composite resources to map.');
    expect(markup).not.toContain('<svg');
  });
});
