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
import { buildTrace } from '../trace/build';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject, ResourceRef } from '../trace/types';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import type { HeadlampPluginLib } from './headlamp';
import { formatTraceCommand } from './trace-helpers';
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
 * The trace of a `Cluster` composite: the composite of the fixture without a
 * namespace, whose references therefore carry the namespace of each composed
 * resource, as a `Cluster` composite's do.
 */
function clusterTrace(file: string): TraceRollup {
  const fixture = loadFixture(file);
  const composite = fixture.objects.find((object) => object.kind === 'App');
  if (!composite) {
    throw new Error(`${file} has no composite resource`);
  }
  const { namespace: omitted, ...metadata } = composite.metadata;
  const refs = (composite.spec?.crossplane?.resourceRefs ?? []).map((ref: ResourceRef) => ({ ...ref, namespace: omitted }));
  const root: K8sObject = { ...composite, metadata, spec: { ...composite.spec, crossplane: { ...composite.spec?.crossplane, resourceRefs: refs } } };
  return rollup(buildTrace(root, [root, ...fixture.objects.filter((object) => object.kind !== 'App')], fixture.events));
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
