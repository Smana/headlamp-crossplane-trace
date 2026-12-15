import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMapGraph } from '../map/source';
import { buildTrace } from '../trace/build';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { HeadlampPluginLib } from './headlamp';
import { TracePage, TraceResult, TraceView } from './trace';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

/** The rolled-up trace of the composite of one fixture, with every object readable. */
export function fixtureTrace(file: string, unreadableIds: ReadonlySet<string> = new Set()): TraceRollup {
  const fixture = loadFixture(file);
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return rollup(buildTrace(root, fixture.objects, fixture.events, unreadableIds));
}

function textOf(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, '\n')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * The topology diagram in the markup of a `TraceView`, from its `<svg` to its close.
 * The badges and the cards draw icons in nested `<svg>` elements, so the diagram
 * is found by its label and ends at the last `</svg>` of its section.
 */
function diagramOf(markup: string): string {
  const label = markup.indexOf('aria-label="Crossplane resource topology:');
  expect(label).toBeGreaterThan(-1);
  const start = markup.lastIndexOf('<svg', label);
  const sectionEnd = markup.indexOf('</section>', label);
  expect(start).toBeGreaterThan(-1);
  expect(sectionEnd).toBeGreaterThan(label);
  return markup.slice(start, markup.lastIndexOf('</svg>', sectionEnd));
}

/** The Bezier edges of a diagram: the paths that start with a move to a port and continue with a curve. */
function edgePaths(diagram: string): string[] {
  return [...diagram.matchAll(/<path d="(M [^"]* C [^"]*)"/g)].map((match) => match[1]);
}

describe('TraceView', () => {
  it('shows the healthy composite as Ready, without a failing leaf', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('healthy.json')} />);
    const text = textOf(markup);

    expect(markup).toContain('role="status" aria-label="Composite resource status"');
    expect(text).toContain('Ready.');
    expect(text).not.toContain('Not Ready.');
    expect(text).not.toContain('Not Ready');
    expect(text).not.toContain('Root cause');
    expect(text).toContain('App/demo-app');
    expect(text).toContain('platform.example.io/v1alpha1');
    for (const kind of ['Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']) {
      expect(text).toContain(kind);
    }
  });

  it('highlights the deepest failing leaf in the banner and shows its Warning event', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('failing-managed.json')} />);
    const text = textOf(markup);

    expect(markup).toContain('role="alert" aria-label="Failing leaf"');
    expect(text).toContain('Not Ready.');
    expect(text).toContain('Deployment/demo-app');
    expect(text).toContain('namespace demo');
    expect(text).toContain('Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found');
    expect(markup).toContain('aria-label="Warning events of Deployment demo-app"');
    expect(markup).toContain('Root cause');
    // The root is open, so its children are in the tree.
    expect(text).toContain('HTTPRoute/demo-app');
    expect(markup).toContain('aria-expanded="true" aria-label="Collapse App demo-app"');
  });

  it('renders a missing composed resource visibly, with its NotFound reason', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('missing-ref.json')} />);
    const text = textOf(markup);

    expect(text).toContain('The deepest resource that is not ready is');
    expect(text).toContain('HTTPRoute/demo-app');
    expect(text).toContain('NotFound');
    expect(text).toContain('gateway.networking.k8s.io/v1 HTTPRoute "demo-app" in namespace "demo" was not found in the cluster.');
    expect(markup).toContain('data-status="missing"');
  });

  it('renders a composed resource the user may not read as not-readable', () => {
    const fixture = loadFixture('healthy.json');
    const withoutService = fixture.objects.filter((object) => object.kind !== 'Service');
    const root = withoutService[0];
    const trace = rollup(buildTrace(root, withoutService, fixture.events, new Set(['v1/Service/demo/demo-app'])));
    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const text = textOf(markup);

    expect(text).toContain('Service/demo-app');
    expect(markup).toContain('data-status="not-readable"');
    expect(text).toContain('NotReadable');
    expect(text).toContain('RBAC');
  });

  it('opens every node on the failing path and keeps the others closed', () => {
    const trace = fixtureTrace('failing-managed.json');
    // The Deployment is failing and on the path, so it is open; a ready leaf has no toggle.
    expect(trace.failingPath).toEqual([trace.root.id, 'apps/v1/Deployment/demo/demo-app']);
    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    expect(markup).not.toContain('aria-expanded="false"');
    expect(markup.match(/aria-expanded="true"/g)).toHaveLength(1);
  });

  it('names the back button and shows the overall status next to the title', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('healthy.json')} onBack={() => {}} />);

    expect(markup).toContain('aria-label="Back to composite resources"');
    expect(textOf(markup)).toContain('Composite Resources');
    expect(markup).toContain('platform.example.io/v1alpha1 · namespace demo');
    expect(markup).toContain('data-status="ready"');
  });

  it('marks the deepest failing leaf as the root cause, and no other node', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('failing-managed.json')} />);
    const tree = markup.slice(markup.indexOf('aria-label="Trace of App demo-app"'));
    const items = tree.split('<li ').filter((part) => part.includes('data-node-id='));

    expect(items).toHaveLength(5);
    const marked = items.filter((part) => part.includes('>Root cause<'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('data-node-id="apps/v1/Deployment/demo/demo-app"');
    expect(marked[0]).toContain('data-status="failing"');
  });

  it('shows the notices and a back button when asked to', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('healthy.json')} notices={['Could not list events: forbidden']} onBack={() => {}} />);
    expect(textOf(markup)).toContain('Could not list events: forbidden');
    expect(markup).toContain('Back to composite resources');
    expect(renderToStaticMarkup(<TraceView trace={fixtureTrace('healthy.json')} />)).not.toContain('Back to composite resources');
  });

  it.each(['healthy.json', 'failing-managed.json', 'missing-ref.json'])(
    'draws the trace of %s as a topology diagram with one card per node and one edge per link',
    (file) => {
      const trace = fixtureTrace(file);
      const graph = buildMapGraph([trace]);
      const markup = renderToStaticMarkup(<TraceView trace={trace} />);
      const diagram = diagramOf(markup);
      const cards = diagram.split('data-topology-node=').slice(1);

      // One diagram per view, and it is a list of the trace's nodes and edges.
      expect(markup.match(/aria-label="Crossplane resource topology:/g)).toHaveLength(1);
      expect(diagram).toContain('role="list"');
      expect(diagram).toContain(`aria-label="Crossplane resource topology: ${graph.nodes.length} nodes, ${graph.edges.length} edges"`);
      expect(cards).toHaveLength(graph.nodes.length);
      for (const node of graph.nodes) {
        expect(diagram).toContain(`data-topology-node="${node.id}"`);
      }
      expect(edgePaths(diagram)).toHaveLength(graph.edges.length);
      for (const edge of graph.edges) {
        expect(diagram).toContain(`aria-label="${nameOf(graph, edge.source)} to ${nameOf(graph, edge.target)}"`);
      }
    }
  );

  it('gives the diagram the statuses and reasons of the trace', () => {
    const failing = renderToStaticMarkup(<TraceView trace={fixtureTrace('failing-managed.json')} />);
    expect(failing).toContain('>2 failing<');
    // The card cuts a long reason short; its label for a screen reader has it whole.
    expect(diagramOf(failing)).toContain(
      'failing: Failed: Failed to pull image &quot;ghcr.io/example/demo-app:v9.9.9&quot;: not found"'
    );

    const missing = renderToStaticMarkup(<TraceView trace={fixtureTrace('missing-ref.json')} />);
    expect(missing).toContain('>1 missing<');
    expect(diagramOf(missing)).toContain('HTTPRoute/demo-app');
    expect(diagramOf(missing)).toContain('not found');
  });

  it('places the diagram after the callout and the notices, and before the tree', () => {
    const markup = renderToStaticMarkup(
      <TraceView trace={fixtureTrace('failing-managed.json')} notices={['Could not list events: forbidden']} />
    );
    const callout = markup.indexOf('role="alert" aria-label="Failing leaf"');
    const notices = markup.indexOf('Could not list events: forbidden');
    const diagram = markup.indexOf('Crossplane resource topology: 5 nodes, 4 edges');
    const tree = markup.indexOf('aria-label="Trace of App demo-app"');

    for (const position of [callout, notices, diagram, tree]) {
      expect(position).toBeGreaterThan(-1);
    }
    expect(callout).toBeLessThan(notices);
    expect(notices).toBeLessThan(diagram);
    expect(diagram).toBeLessThan(tree);
  });
});

/** `Kind/name` of the node an edge's end names. */
function nameOf(graph: ReturnType<typeof buildMapGraph>, id: string): string {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (!node) {
    throw new Error(`${id} is not a node of the graph`);
  }
  return `${node.kind}/${node.name}`;
}

describe('TracePage', () => {
  const params = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };

  /** A Headlamp library that answers no cluster request, with the router Headlamp v0.45 gives a page. */
  function headlamp(options: { useParams?: () => Record<string, string | undefined> } = {}): HeadlampPluginLib {
    return {
      registerSidebarEntry() {},
      registerRoute() {},
      ApiProxy: { request: async () => ({ items: [] }) },
      ...(options.useParams ? { ReactRouter: { useHistory: () => ({ push() {} }), useParams: options.useParams } } : {}),
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the composite resource from useParams() when the route is rendered without a match', () => {
    const markup = renderToStaticMarkup(<TracePage lib={headlamp({ useParams: () => params })} />);
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Loading the trace of App demo-app');
  });

  it('reads the composite resource from the page path when there is no match and no useParams()', () => {
    for (const pathname of ['/c/prod/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app', '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app']) {
      vi.stubGlobal('window', { location: { pathname } });
      expect(textOf(renderToStaticMarkup(<TracePage lib={headlamp()} />))).toContain('Loading the trace of App demo-app');
    }
  });

  it('asks for a composite resource when neither a match, useParams() nor the page path names one', () => {
    vi.stubGlobal('window', { location: { pathname: '/c/prod/crossplane' } });
    expect(renderToStaticMarkup(<TracePage lib={headlamp()} />)).toContain('open a composite resource');
    expect(
      renderToStaticMarkup(<TracePage lib={headlamp({ useParams: () => ({ group: 'g' }) })} match={{ params: {} }} />)
    ).toContain('open a composite resource');
  });

  it('prefers useParams(), then the match, over the page path', () => {
    const pathname = '/c/prod/crossplane/trace/platform.example.io/v1alpha1/App/demo/from-path';
    vi.stubGlobal('window', { location: { pathname } });

    const fromMatch = renderToStaticMarkup(
      <TracePage lib={headlamp({ useParams: () => ({}) })} match={{ params: { ...params, name: 'from-match' } }} />
    );
    const fromHook = renderToStaticMarkup(
      <TracePage
        lib={headlamp({ useParams: () => ({ ...params, name: 'from-hook' }) })}
        match={{ params: { ...params, name: 'from-match' } }}
      />
    );

    expect(textOf(fromMatch)).toContain('Loading the trace of App from-match');
    expect(textOf(fromHook)).toContain('Loading the trace of App from-hook');
  });
});

describe('TraceResult', () => {
  const target = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };

  it('says when the composite resource itself is not found', () => {
    const markup = renderToStaticMarkup(<TraceResult loaded={{ state: 'not-found', target }} />);
    expect(markup).toContain('role="alert"');
    expect(textOf(markup)).toContain('App demo-app was not found in namespace demo (platform.example.io/v1alpha1).');
  });

  it('shows why the composite resource could not be read', () => {
    const markup = renderToStaticMarkup(<TraceResult loaded={{ state: 'error', target, message: 'forbidden' }} />);
    expect(markup).toContain('role="alert"');
    expect(textOf(markup)).toContain('forbidden');
  });

  it('renders a loaded trace', () => {
    const trace = fixtureTrace('healthy.json');
    expect(textOf(renderToStaticMarkup(<TraceResult loaded={{ state: 'trace', trace, notices: [] }} />))).toContain('Ready.');
  });
});
