import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompositeResourceListView, traceHref } from './list';
import { fixtureRow, fixtureRows } from './rows.test';

function textOf(markup: string): string {
  return markup.replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&');
}

describe('traceHref', () => {
  const row = fixtureRow('healthy');
  const trace = '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is the trace route of the row in the cluster the list is open on', () => {
    expect(traceHref({ Utils: { getCluster: () => 'prod' } }, row)).toBe(`/c/prod${trace}`);
  });

  it('reads the cluster from the page path when the library has no Utils', () => {
    vi.stubGlobal('window', { location: { pathname: '/c/prod/crossplane' } });
    expect(traceHref({}, row)).toBe(`/c/prod${trace}`);
  });

  it('is the route without a cluster prefix when no cluster is selected', () => {
    expect(traceHref({ Utils: { getCluster: () => undefined } }, row)).toBe(trace);
    expect(traceHref({}, row)).toBe(trace);
  });
});

describe('CompositeResourceListView', () => {
  it('renders without a cluster and shows the row columns', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={[fixtureRow('healthy')]} />);
    const text = textOf(markup);

    for (const column of ['Kind', 'Namespace', 'Name', 'Ready', 'Synced', 'Status', 'Failing Leaf / Reason']) {
      expect(text).toContain(column);
    }
    expect(text).toContain('App');
    expect(text).toContain('demo');
    expect(text).toContain('ready');
    expect(text).toContain('True');
  });

  it('lists failing and missing rows above the healthy one, naming the failing leaf and its reason', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={fixtureRows()} />);
    const text = textOf(markup);
    const missing = text.indexOf('demo-app (missing-ref)');
    const failing = text.indexOf('demo-app (failing-managed)');
    const healthy = text.indexOf('demo-app (healthy)');

    expect(missing).toBeGreaterThan(-1);
    expect(failing).toBeGreaterThan(missing);
    expect(healthy).toBeGreaterThan(failing);
    expect(text).toContain('Deployment/demo-app');
    expect(text).toContain('Failed: Failed to pull image');
    expect(text).toContain('HTTPRoute/demo-app');
    expect(text).toContain('NotFound: ');
    expect(text).toContain('missing');
    expect(text).toContain('failing');
  });

  it('shows the notices and an empty message when there are no rows', () => {
    const text = textOf(
      renderToStaticMarkup(
        <CompositeResourceListView rows={[]} notices={['Could not list events: forbidden']} loading />
      )
    );
    expect(text).toContain('Could not list events: forbidden');
    expect(text).toContain('Loading composite resources…');
    expect(textOf(renderToStaticMarkup(<CompositeResourceListView rows={[]} />))).toContain('No composite resources found.');
  });

  it('shows the heading and counts the rows by status', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={fixtureRows()} />);
    const text = textOf(markup);
    const summary = /<div[^>]*role="group"[^>]*>(.*?)<\/div>/s.exec(markup)?.[1] ?? '';

    expect(text).toContain('Crossplane Composite Resources');
    expect(text).toContain('Discovered dynamically across Crossplane v2 XRDs');
    // One chip per status of the three rows, each counting with tabular digits.
    expect(textOf(summary).split('\n').map((line) => line.trim()).filter((line) => line !== '')).toEqual(['Total', '3', '1 Failing', '1 Missing', '1 Ready']);
    expect(summary).toContain('data-status="failing"');
  });

  it('uses the shared status badge for the status of a row', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={[fixtureRow('missing-ref')]} />);
    expect(markup).toContain('data-status="missing"');
    expect(markup).toContain('font-variant-numeric:tabular-nums');
  });

  it('makes rows activatable when a selection handler is given', () => {
    const rows = fixtureRows();
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={rows} onSelect={() => {}} />);
    expect(markup).toContain('role="link"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain('Trace App demo-app (healthy) in namespace demo');
    expect(renderToStaticMarkup(<CompositeResourceListView rows={rows} />)).not.toContain('role="link"');
  });

  it('renders one table row per composite resource inside the body when no selection handler is given', () => {
    const rows = fixtureRows();
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={rows} />);
    const body = /<tbody>(.*?)<\/tbody>/s.exec(markup)?.[1];

    expect(body).toBeDefined();
    expect(body?.match(/<tr>/g) ?? []).toHaveLength(rows.length);
    // Every cell sits inside a row, none directly in the body.
    expect(body?.match(/<td\b/g) ?? []).toHaveLength(rows.length * 7);
    expect(body?.startsWith('<td')).toBe(false);
  });
});
