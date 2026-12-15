import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMapGraph } from '../map/source';
import { buildTrace, nodeId } from '../trace/build';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject, ResourceRef } from '../trace/types';
import type { TraceFetcher, TraceRef, TraceTarget } from '../data/useTrace';
import { UNAVAILABLE_MESSAGE } from '../data/useTrace';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { CLUSTER_SCOPE, traceRouteParams, type HeadlampPluginLib } from './headlamp';
import { traceHref } from './list';
import { formatTraceCommand } from './trace-helpers';
import { TracePage, TraceView } from './trace';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

/**
 * The rolled-up trace of the composite of one fixture, with every object readable.
 *
 * `changes` rewrites the composite: without its conditions, paused through the
 * annotation Crossplane reads, or referencing only some kinds. `withObjectsOf`
 * composes it with the objects of another fixture instead of its own, and
 * `withoutKinds` leaves the objects of those kinds out of the cluster.
 */
export function fixtureTrace(
  file: string,
  changes: {
    unreadableIds?: ReadonlySet<string>;
    withoutConditions?: boolean;
    paused?: boolean;
    referencing?: string[];
    withObjectsOf?: string;
    withoutKinds?: string[];
  } = {}
): TraceRollup {
  const fixture = loadFixture(file);
  const composite = fixture.objects.find((object) => object.kind === 'App');
  if (!composite) {
    throw new Error(`${file} has no composite resource`);
  }
  const refs = composite.spec?.crossplane?.resourceRefs ?? [];
  const root: K8sObject = {
    ...composite,
    ...(changes.withoutConditions ? { status: undefined } : {}),
    ...(changes.paused ? { metadata: { ...composite.metadata, annotations: { 'crossplane.io/paused': 'true' } } } : {}),
    ...(changes.referencing
      ? { spec: { ...composite.spec, crossplane: { ...composite.spec?.crossplane, resourceRefs: refs.filter((ref: ResourceRef) => changes.referencing?.includes(ref.kind)) } } }
      : {}),
  };
  const objects = changes.withObjectsOf ? loadFixture(changes.withObjectsOf).objects : fixture.objects;
  const composed = objects.filter((object) => object.kind !== 'App' && !changes.withoutKinds?.includes(object.kind));
  return rollup(buildTrace(root, [root, ...composed], fixture.events, changes.unreadableIds ?? new Set()));
}

/** The callout at the top of a `TraceView`: the section that is an alert or names the composite resource's status. */
function calloutOf(markup: string): string {
  const start = markup.search(/<section(?=[^>]*role="(?:alert|status)")(?=[^>]*aria-label="(?:Root cause|Composite resource status)")[^>]*>/);
  expect(start).toBeGreaterThan(-1);
  const end = markup.indexOf('</section>', start);
  expect(end).toBeGreaterThan(start);
  return markup.slice(start, end);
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
  it('shows the healthy composite as Ready, without a root cause', () => {
    const trace = fixtureTrace('healthy.json');
    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const text = textOf(markup);

    expect(trace.root.nodeStatus).toBe('Ready');
    expect(markup).not.toContain('role="alert"');
    expect(textOf(calloutOf(markup))).toContain('Ready.');
    expect(text).not.toContain('Not Ready');
    expect(text).not.toContain('Root cause');
    expect(text).toContain('App/demo-app');
    expect(text).toContain('platform.example.io/v1alpha1');
    for (const kind of ['Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']) {
      expect(text).toContain(kind);
    }
  });

  it('does not show a Ready callout for a composite whose status is Unknown', () => {
    // A composite without conditions, above children that have none either: nothing in the trace is known.
    // The Deployment is left out of the cluster because the composite still owns it.
    const trace = fixtureTrace('healthy.json', { withoutConditions: true, referencing: ['HTTPRoute', 'ServiceAccount', 'Service'], withoutKinds: ['Deployment'] });
    expect(trace.root.nodeStatus).toBe('Unknown');

    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const callout = textOf(calloutOf(markup));

    expect(markup).not.toContain('role="alert"');
    expect(callout).not.toContain('Ready.');
    expect(callout).toContain('Status unknown.');
    expect(callout).toContain('App/demo-app');
    expect(callout).toContain('unknown');
    expect(textOf(markup)).not.toContain('Root cause');
  });

  it('says a composite is still being reconciled while it is Progressing, without naming a root cause', () => {
    // The composite of failing-managed.json above the healthy Deployment: it is creating resources that are all Ready.
    const trace = fixtureTrace('failing-managed.json', { withObjectsOf: 'healthy.json' });
    expect(trace.root.nodeStatus).toBe('Progressing');

    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const callout = textOf(calloutOf(markup));

    expect(markup).not.toContain('role="alert"');
    expect(callout).not.toContain('Ready.');
    expect(callout).toContain('Not Ready yet.');
    expect(callout).toContain('still being reconciled');
    expect(callout).toContain('progressing');
    expect(textOf(markup)).not.toContain('Root cause');
  });

  it('names a composite that has been Progressing for too long as the root cause', () => {
    const fixture = loadFixture('failing-managed.json');
    const app = fixture.objects[0];
    const healthy = loadFixture('healthy.json').objects;
    const objects = [app, ...healthy.filter((object) => object.kind !== 'App')];
    const trace = rollup(buildTrace(app, objects, fixture.events), { now: Date.parse('2026-12-10T13:27:00Z') });
    expect(trace.root.nodeStatus).toBe('Stuck');

    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const callout = textOf(calloutOf(markup));

    expect(callout).toContain('Root cause');
    expect(callout).toContain('Not Ready.');
    expect(callout).toContain('App/demo-app');
    expect(callout).toContain('Creating: Unready resources: deployment');
    // The tree marks the composite itself, and no node below it.
    const tree = markup.slice(markup.indexOf('aria-label="Trace of App demo-app"'));
    expect(tree.split('<li ').filter((part) => part.includes('>Root cause<'))).toHaveLength(1);
  });

  it('says a paused composite is paused, without naming a root cause', () => {
    const trace = fixtureTrace('healthy.json', { paused: true });
    expect(trace.root.nodeStatus).toBe('Paused');

    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const callout = textOf(calloutOf(markup));

    expect(markup).not.toContain('role="alert"');
    expect(callout).not.toContain('Ready.');
    expect(callout).toContain('Reconciliation of');
    expect(callout).toContain('is paused');
  });

  it('highlights the deepest failing leaf in the banner and shows its Warning event', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('failing-managed.json')} />);
    const text = textOf(markup);

    expect(markup).toContain('role="alert" aria-label="Root cause"');
    expect(text).toContain('Not Ready.');
    expect(text).toContain('Deployment/demo-app');
    expect(text).toContain('namespace demo');
    expect(text).toContain('Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found');
    expect(markup).toContain('aria-label="Events of Deployment demo-app"');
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
    expect(markup).toContain('data-status="Missing"');
  });

  it('renders a composed resource the user may not read as not-readable', () => {
    const fixture = loadFixture('healthy.json');
    const withoutService = fixture.objects.filter((object) => object.kind !== 'Service');
    const root = withoutService[0];
    const trace = rollup(buildTrace(root, withoutService, fixture.events, new Set(['v1/Service/demo/demo-app'])));
    const markup = renderToStaticMarkup(<TraceView trace={trace} />);
    const text = textOf(markup);

    expect(text).toContain('Service/demo-app');
    expect(markup).toContain('data-status="Forbidden"');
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
    expect(markup).toContain('data-status="Ready"');
  });

  it('marks the deepest failing leaf as the root cause, and no other node', () => {
    const markup = renderToStaticMarkup(<TraceView trace={fixtureTrace('failing-managed.json')} />);
    const tree = markup.slice(markup.indexOf('aria-label="Trace of App demo-app"'));
    const items = tree.split('<li ').filter((part) => part.includes('data-node-id='));

    expect(items).toHaveLength(5);
    const marked = items.filter((part) => part.includes('>Root cause<'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('data-node-id="apps/v1/Deployment/demo/demo-app"');
    expect(marked[0]).toContain('data-status="Failing"');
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
    const callout = markup.indexOf('role="alert" aria-label="Root cause"');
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

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

/** Renders `ui` under Headlamp's `scheme` theme, for a test to read with Testing Library's queries. */
function renderThemed(ui: ReactElement, scheme: ColorScheme) {
  return renderWithTheme(<ThemeProvider theme={headlampTheme(scheme)}>{ui}</ThemeProvider>, scheme);
}

/**
 * The composite of the fixture as a `Cluster` composite: the same object
 * without a namespace, whose references therefore carry the namespace of
 * each composed resource, as a `Cluster` composite's do.
 */
function clusterComposite(file: string): K8sObject {
  const composite = loadFixture(file).objects.find((object) => object.kind === 'App');
  if (!composite) {
    throw new Error(`${file} has no composite resource`);
  }
  const { namespace: omitted, ...metadata } = composite.metadata;
  const refs = (composite.spec?.crossplane?.resourceRefs ?? []).map((ref: ResourceRef) => ({ ...ref, namespace: omitted }));
  return { ...composite, metadata, spec: { ...composite.spec, crossplane: { ...composite.spec?.crossplane, resourceRefs: refs } } };
}

/** The trace of a `Cluster` composite: `clusterComposite`, rolled up above the other objects of the fixture. */
function clusterTrace(file: string): TraceRollup {
  const root = clusterComposite(file);
  return rollup(buildTrace(root, [root, ...loadFixture(file).objects.filter((object) => object.kind !== 'App')], loadFixture(file).events));
}

/** An event about the Deployment of the fixtures, last seen at `lastTimestamp`. */
function deploymentEvent(type: 'Normal' | 'Warning', reason: string, message: string, lastTimestamp: string): K8sEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: `demo-app-${reason.toLowerCase()}-${lastTimestamp}`, namespace: 'demo' },
    involvedObject: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app', namespace: 'demo' },
    type,
    reason,
    message,
    lastTimestamp,
  };
}

const SCHEMES: ColorScheme[] = ['light', 'dark'];

describe('TraceView on Headlamp\'s MUI theme', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(SCHEMES)('copies the exact crossplane resource trace command of a Namespaced composite in %s mode', async (scheme) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const trace = fixtureTrace('healthy.json');
    renderThemed(<TraceView trace={trace} />, scheme);

    fireEvent.click(screen.getByRole('button', { name: `Copy the command: ${formatTraceCommand({ kind: 'App', name: 'demo-app', namespace: 'demo' })}` }));
    await waitFor(() => expect(writeText.mock.calls).toEqual([['crossplane resource trace App/demo-app -n demo']]));
    // The command stays on the page, selected for a manual copy, and the button says it copied.
    expect(screen.getByText('crossplane resource trace App/demo-app -n demo')).not.toBeNull();
    expect(screen.getByRole('status', { name: 'Copy status' }).textContent).toBe('Copied to the clipboard.');
    await waitFor(() => expect(screen.getByRole('button', { name: /Copy the command: crossplane resource trace App\/demo-app -n demo$/ }).textContent).toBe('Copied'));
  });

  it.each(SCHEMES)('copies the command of a Cluster composite without a namespace in %s mode, and marks the composite as Cluster', (scheme) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const trace = clusterTrace('healthy.json');
    expect(trace.root.namespace).toBe('');
    renderThemed(<TraceView trace={trace} />, scheme);

    fireEvent.click(screen.getByRole('button', { name: /Copy the command/ }));
    expect(writeText.mock.calls).toEqual([['crossplane resource trace App/demo-app']]);
    expect(screen.getByTitle('A cluster-scoped composite resource').textContent).toBe('Cluster');
  });

  it.each(SCHEMES)('says when the clipboard refuses, instead of pretending to have copied in %s mode', async (scheme) => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} />, scheme);

    fireEvent.click(screen.getByRole('button', { name: /Copy the command/ }));
    expect((await screen.findByRole('status', { name: 'Copy status' })).textContent).toBe('The clipboard is not available: select the command and copy it.');
    expect(screen.getByRole('button', { name: /Copy the command/ }).textContent).toBe('Copy CLI');
  });

  it.each(SCHEMES)('links every present node to Headlamp\'s resource detail route in %s mode', (scheme) => {
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} />, scheme);

    expect(screen.getByRole('link', { name: 'Open App demo-app in Headlamp' }).getAttribute('href')).toBe('/demo/apps.platform.example.io/demo-app');
    expect(screen.getByRole('link', { name: 'Open Deployment demo-app in Headlamp' }).getAttribute('href')).toBe('/demo/deployments/demo-app');
    expect(screen.getByRole('link', { name: 'Open HTTPRoute demo-app in Headlamp' }).getAttribute('href')).toBe('/demo/httproutes.gateway.networking.k8s.io/demo-app');
    expect(screen.getByRole('link', { name: 'Open Service demo-app in Headlamp' }).getAttribute('href')).toBe('/demo/services/demo-app');
  });

  it.each(SCHEMES)('leads the node links where the page says, which inside Headlamp is the cluster the page is open on in %s mode', (scheme) => {
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} nodeHref={(node) => `/c/prod/${node.kind}/${node.name}`} />, scheme);
    expect(screen.getByRole('link', { name: 'Open Deployment demo-app in Headlamp' }).getAttribute('href')).toBe('/c/prod/Deployment/demo-app');
  });

  it('does not link a composed resource that is not in the cluster', () => {
    renderThemed(<TraceView trace={fixtureTrace('missing-ref.json')} />, 'light');
    const item = screen.getByRole('list', { name: 'Trace of App demo-app' }).querySelector('[data-node-id="gateway.networking.k8s.io/v1/HTTPRoute/demo/demo-app"]');
    expect(item?.querySelector('a')).toBeNull();
    expect(item?.textContent).toContain('HTTPRoute/demo-app');
  });

  it.each(SCHEMES)('shows the Normal and the Warning events of a node, the most recent first, in %s mode', (scheme) => {
    const fixture = loadFixture('failing-managed.json');
    const events = [
      deploymentEvent('Warning', 'Failed', 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found', '2026-12-15T10:00:00Z'),
      deploymentEvent('Normal', 'Pulled', 'Successfully pulled image "ghcr.io/example/demo-app:v1.0.0"', '2026-12-15T10:05:00Z'),
      deploymentEvent('Normal', 'ScalingReplicaSet', 'Scaled up replica set demo-app-6d9f to 2', '2026-12-15T10:10:00Z'),
    ];
    const trace = rollup(buildTrace(fixture.objects[0], fixture.objects, events));
    renderThemed(<TraceView trace={trace} />, scheme);

    const items = within(screen.getByRole('list', { name: 'Events of Deployment demo-app' })).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'NormalScalingReplicaSet: Scaled up replica set demo-app-6d9f to 2',
      'NormalPulled: Successfully pulled image "ghcr.io/example/demo-app:v1.0.0"',
      'WarningFailed: Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
    ]);
  });

  it.each(SCHEMES)('shows the root-cause callout for a failing composite and for a missing composed resource in %s mode', (scheme) => {
    renderThemed(<TraceView trace={fixtureTrace('failing-managed.json')} />, scheme);
    expect(screen.getByRole('alert', { name: 'Root cause' }).textContent).toContain('The deepest resource that is not ready is Deployment/demo-app');
    cleanup();
    renderThemed(<TraceView trace={fixtureTrace('missing-ref.json')} />, scheme);
    expect(screen.getByRole('alert', { name: 'Root cause' }).textContent).toContain('HTTPRoute/demo-app');
  });

  it.each(SCHEMES)('does not show a Ready callout for a composite whose status is Unknown in %s mode', (scheme) => {
    const trace = fixtureTrace('healthy.json', { withoutConditions: true, referencing: ['HTTPRoute', 'ServiceAccount', 'Service'], withoutKinds: ['Deployment'] });
    expect(trace.root.nodeStatus).toBe('Unknown');
    renderThemed(<TraceView trace={trace} />, scheme);

    expect(screen.queryByRole('alert')).toBeNull();
    const callout = screen.getByRole('status', { name: 'Composite resource status' });
    expect(callout.textContent ?? '').not.toMatch(/Ready\./);
    expect(callout.textContent).toContain('Status unknown.');
  });

  it('shows a Ready callout only while the composite itself is Ready', () => {
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} />, 'light');
    expect(screen.getByRole('status', { name: 'Composite resource status' }).textContent).toContain('Ready.');
  });

  it.each(SCHEMES)('marks a stale composite in the header, next to its status, in %s mode', (scheme) => {
    const trace = fixtureTrace('healthy.json');
    renderThemed(<TraceView trace={{ ...trace, root: { ...trace.root, stale: true } }} />, scheme);

    const heading = screen.getByRole('heading', { level: 2, name: 'App/demo-app' }).closest('header');
    expect(heading?.querySelector('[data-status="Ready"][data-stale="true"]')).not.toBeNull();
    // The stale marker explains itself on hover.
    expect(heading?.querySelector('[data-stale="true"] [title]')?.getAttribute('title')).toContain('Stale');
  });

  it('offers Refresh only when the page can ask for the trace again', () => {
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} onRefresh={() => {}} />, 'light');
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toBeNull();
    cleanup();
    renderThemed(<TraceView trace={fixtureTrace('healthy.json')} />, 'light');
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  });

  it('spells no colour of its own: every colour comes from the theme', () => {
    const source = readFileSync(join(import.meta.dirname, 'trace.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/rgba?\(/);
  });
});

describe('TracePage', () => {
  const params = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };
  const apiVersion = `${params.group}/${params.version}`;

  /** A Headlamp library that answers no cluster request, with the router Headlamp v0.45 gives a page. */
  function headlamp(options: { useParams?: () => Record<string, string | undefined> } = {}): HeadlampPluginLib {
    return {
      registerSidebarEntry() {},
      registerRoute() {},
      ApiProxy: { request: async () => ({ items: [] }) },
      ...(options.useParams ? { ReactRouter: { useHistory: () => ({ push() {} }), useParams: options.useParams } } : {}),
    };
  }

  /**
   * A `TraceFetcher` that answers `objects` by node id, a 404 for anything
   * else and a number with that HTTP status, records what it was asked and
   * watches nothing. The cluster objects of the fixture, by id, are `clusterOf`.
   */
  function fakeFetcher(objects: Record<string, K8sObject | number>) {
    const gets: TraceRef[] = [];
    const watches: TraceTarget[] = [];
    const fetcher = {
      async get(ref) {
        gets.push({ ...ref });
        const answer = objects[nodeId(ref.apiVersion, ref.kind, ref.namespace, ref.name)];
        if (answer === undefined) {
          throw Object.assign(new Error(`${ref.kind} ${ref.name} not found`), { status: 404 });
        }
        if (typeof answer === 'number') {
          throw Object.assign(new Error(`the API answered ${answer} for ${ref.kind} ${ref.name}`), { status: answer });
        }
        return structuredClone(answer);
      },
      listOwned: async () => [],
      listEvents: async () => [],
      watch(target) {
        watches.push({ ...target });
        return () => {};
      },
    } satisfies TraceFetcher;
    return { fetcher, gets, watches };
  }

  /** A `TraceFetcher` whose every read stays pending, for the page's loading state. */
  function pendingFetcher(): TraceFetcher {
    return {
      get: () => new Promise<K8sObject>(() => {}),
      listOwned: () => new Promise<K8sObject[]>(() => {}),
      listEvents: () => new Promise<K8sEvent[]>(() => {}),
      watch: () => () => {},
    } satisfies TraceFetcher;
  }

  /** The objects of a fixture by node id, as a fake cluster answers them. */
  function clusterOf(file: string): Record<string, K8sObject> {
    return Object.fromEntries(
      loadFixture(file).objects.map((object) => [nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name), object])
    );
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows a skeleton, and says which trace it is loading, while useTrace reads the composite resource', () => {
    renderThemed(<TracePage lib={headlamp({ useParams: () => params })} fetcher={pendingFetcher()} />, 'light');

    expect(screen.getByRole('status').textContent).toBe('Loading the trace of App demo-app…');
    expect(document.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    // Nothing of the trace is on the page yet: no heading, no callout.
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads the composite resource from the page path when there is no match and no useParams()', () => {
    for (const pathname of ['/c/prod/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app', '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app']) {
      vi.stubGlobal('window', { location: { pathname } });
      const markup = renderToStaticMarkup(<TracePage lib={headlamp()} fetcher={pendingFetcher()} />);
      expect(markup).toContain('role="status"');
      expect(textOf(markup)).toContain('Loading the trace of App demo-app');
      expect(markup).toContain('MuiSkeleton-root');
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
      <TracePage lib={headlamp({ useParams: () => ({}) })} match={{ params: { ...params, name: 'from-match' } }} fetcher={pendingFetcher()} />
    );
    const fromHook = renderToStaticMarkup(
      <TracePage
        lib={headlamp({ useParams: () => ({ ...params, name: 'from-hook' }) })}
        match={{ params: { ...params, name: 'from-match' } }}
        fetcher={pendingFetcher()}
      />
    );

    expect(textOf(fromMatch)).toContain('Loading the trace of App from-match');
    expect(textOf(fromHook)).toContain('Loading the trace of App from-hook');
  });

  it('renders the trace useTrace reads, and reads it again when Refresh is clicked', async () => {
    const fake = fakeFetcher(clusterOf('healthy.json'));
    renderThemed(<TracePage lib={headlamp()} match={{ params }} fetcher={fake.fetcher} />, 'light');

    expect((await screen.findByRole('heading', { level: 2, name: 'App/demo-app' })).textContent).toBe('App/demo-app');
    expect(screen.getByRole('status', { name: 'Composite resource status' }).textContent).toContain('Ready.');
    // The composite resource was read as the route names it: namespace and all.
    expect(fake.gets[0]).toEqual({ apiVersion, kind: 'App', name: 'demo-app', namespace: 'demo' });
    const reads = fake.gets.length;
    // While the trace is read again, the one on the page stays, and Refresh waits.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('heading', { level: 2, name: 'App/demo-app' })).not.toBeNull();
    await waitFor(() => expect(fake.gets).toHaveLength(reads * 2));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('shows why the trace could not be read, with a Retry button that reads it again', async () => {
    const fake = fakeFetcher({ [nodeId(apiVersion, 'App', 'demo', 'demo-app')]: 500 });
    renderThemed(<TracePage lib={headlamp()} match={{ params }} fetcher={fake.fetcher} />, 'light');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load the trace of App demo-app: HTTP 500: the API answered 500 for App demo-app');
    expect(screen.queryByRole('heading')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fake.gets).toHaveLength(2));
    expect(screen.getByRole('alert').textContent).toContain('Could not load the trace of App demo-app');
  });

  it('says when the composite resource is not found, in which namespace or cluster-wide, and offers to look again', async () => {
    const fake = fakeFetcher({});
    const page = renderThemed(<TracePage lib={headlamp()} match={{ params }} fetcher={fake.fetcher} />, 'light');
    expect((await screen.findByRole('alert')).textContent).toContain('App demo-app was not found in namespace demo (platform.example.io/v1alpha1).');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fake.gets).toHaveLength(2));

    // A Cluster composite is not looked for in a namespace.
    page.rerender(
      <ThemeProvider theme={headlampTheme('light')}>
        <TracePage lib={headlamp()} match={{ params: { ...params, namespace: CLUSTER_SCOPE } }} fetcher={fake.fetcher} />
      </ThemeProvider>
    );
    expect((await screen.findByRole('alert')).textContent).toContain('App demo-app was not found in the cluster (platform.example.io/v1alpha1).');
  });

  it('says Headlamp cannot reach a cluster from here, without a Retry that could change nothing', async () => {
    // The one test of this file that lets `useTrace` find Headlamp's `ApiProxy` itself, which caches what it found.
    delete (globalThis as { pluginLib?: unknown }).pluginLib;
    renderThemed(<TracePage lib={headlamp()} match={{ params }} />, 'light');

    expect((await screen.findByRole('alert')).textContent).toBe(UNAVAILABLE_MESSAGE);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('never shows the trace of one composite resource under the name of another', async () => {
    const fake = fakeFetcher(clusterOf('healthy.json'));
    const page = renderThemed(<TracePage lib={headlamp()} match={{ params }} fetcher={fake.fetcher} />, 'light');
    await screen.findByRole('heading', { level: 2, name: 'App/demo-app' });

    // The route now names a composite resource the cluster does not have.
    page.rerender(
      <ThemeProvider theme={headlampTheme('light')}>
        <TracePage lib={headlamp()} match={{ params: { ...params, name: 'gone' } }} fetcher={fake.fetcher} />
      </ThemeProvider>
    );
    expect((await screen.findByRole('alert')).textContent).toContain('App gone was not found in namespace demo');
    expect(screen.queryByRole('heading', { level: 2, name: 'App/demo-app' })).toBeNull();
  });

  it('traces a Cluster composite from a _cluster route, without a namespace', async () => {
    const cluster = clusterComposite('healthy.json');
    const fake = fakeFetcher({ ...clusterOf('healthy.json'), [nodeId(apiVersion, 'App', '', 'demo-app')]: cluster });
    renderThemed(<TracePage lib={headlamp()} match={{ params: { ...params, namespace: CLUSTER_SCOPE } }} fetcher={fake.fetcher} />, 'light');

    expect((await screen.findByRole('heading', { level: 2, name: 'App/demo-app' })).textContent).toBe('App/demo-app');
    expect(screen.getByTitle('A cluster-scoped composite resource').textContent).toBe('Cluster');
    expect(screen.getByText(formatTraceCommand({ kind: 'App', name: 'demo-app' }))).not.toBeNull();
    // Read cluster-wide, and watched cluster-wide: no namespace, not an empty one.
    expect(fake.gets[0]).toEqual({ apiVersion, kind: 'App', name: 'demo-app', namespace: '' });
    expect(fake.watches).toEqual([{ apiVersion, kind: 'App', name: 'demo-app' }]);
  });

  it('leads from a Cluster composite in the list to a trace route with no empty segment, which the page reads as cluster-scoped', async () => {
    const href = traceHref({ Utils: { getCluster: () => 'prod' } }, { apiVersion, kind: 'App', namespace: '', name: 'demo-app' });
    expect(href).toBe('/c/prod/crossplane/trace/platform.example.io/v1alpha1/App/_cluster/demo-app');
    expect(href).not.toContain('//');
    expect(traceRouteParams(undefined, undefined, href)).toEqual({ ...params, namespace: CLUSTER_SCOPE });

    // The page reads the same parameters from the link's path when Headlamp gives it neither a match nor useParams().
    const fromPath = traceRouteParams(undefined, undefined, href);
    if (!fromPath) {
      throw new Error(`${href} does not name a composite resource`);
    }
    const cluster = clusterComposite('healthy.json');
    const fake = fakeFetcher({ ...clusterOf('healthy.json'), [nodeId(apiVersion, 'App', '', 'demo-app')]: cluster });
    renderThemed(<TracePage lib={headlamp()} match={{ params: fromPath }} fetcher={fake.fetcher} />, 'light');

    expect((await screen.findByRole('heading', { level: 2, name: 'App/demo-app' })).textContent).toBe('App/demo-app');
    expect(fake.gets[0]?.namespace).toBe('');
    expect(fake.watches[0]).toEqual({ apiVersion, kind: 'App', name: 'demo-app' });
  });
});
