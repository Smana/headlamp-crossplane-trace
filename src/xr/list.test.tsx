import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompositeResourceListView, traceHref } from './list';
import { fixtureRow, fixtureRows } from './rows.test';
import type { CompositeResourceRow, CompositeRowFilter } from './rows';

function textOf(markup: string): string {
  return markup.replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&');
}

/** The options of the `select` with `label`, in order: their text, as the browser shows it. */
function optionsOf(markup: string, label: string): string[] {
  const select = new RegExp(`<select[^>]*aria-label="${label}"[^>]*>(.*?)</select>`, 's').exec(markup)?.[1] ?? undefined;
  if (select === undefined) {
    throw new Error(`no select labelled ${label}`);
  }
  return [...select.matchAll(/<option[^>]*>(.*?)<\/option>/g)].map(([, option]) => option);
}

/** Five rows over three kinds and three namespaces, with every status a filter selects. */
function variedRows(): CompositeResourceRow[] {
  const base = fixtureRow('healthy');
  const row = (kind: string, namespace: string, name: string, status: CompositeResourceRow['status']): CompositeResourceRow => ({
    ...base,
    id: `${kind}/${namespace}/${name}`,
    kind,
    namespace,
    name,
    status,
    failingLeaf: null,
    ready: undefined,
    synced: undefined,
  });
  return [row('PostgreSQL', 'team-b', 'db', 'ready'), row('App', 'team-a', 'web', 'failing'), row('Bucket', 'team-a', 'assets', 'missing'), row('App', 'demo', 'demo-app', 'ready'), row('Bucket', 'team-b', 'logs', 'ready')];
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

  it('renders the status chips as toggle buttons: Total pressed, which shows every row, and no status selected', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={fixtureRows()} />);
    const summary = /<div[^>]*role="group"[^>]*>(.*?)<\/div>/s.exec(markup)?.[1] ?? '';
    const buttons = summary.match(/<button\b[^>]*>/g) ?? [];

    expect(buttons).toHaveLength(4);
    for (const button of buttons) {
      expect(button).toContain('type="button"');
    }
    expect(buttons[0]).toContain('aria-pressed="true"');
    for (const button of buttons.slice(1)) {
      expect(button).toContain('aria-pressed="false"');
    }
    // Total, Failing, Missing, Ready: each toggle wraps its chip, which keeps its badge.
    expect(summary.match(/data-status="(failing|missing|ready)"/g)).toHaveLength(3);
    expect(textOf(summary).split('\n').map((line) => line.trim()).filter((line) => line !== '')).toEqual(['Total', '3', '1 Failing', '1 Missing', '1 Ready']);
  });

  it('presses the chip of the selected status, and no longer Total', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={fixtureRows()} initialFilter={{ query: '', kind: '', namespace: '', status: 'failing' }} />);
    const summary = /<div[^>]*role="group"[^>]*>(.*?)<\/div>/s.exec(markup)?.[1] ?? '';
    const pressed = [...summary.matchAll(/<button\b[^>]*aria-pressed="(true|false)"[^>]*>(.*?)<\/button>/gs)].map(([, isPressed, inner]) => [
      isPressed,
      textOf(inner).split('\n').map((line) => line.trim()).filter((line) => line !== '').join(' '),
    ]);

    expect(pressed).toEqual([
      ['false', 'Total 3'],
      ['true', '1 Failing'],
      ['false', '1 Missing'],
      ['false', '1 Ready'],
    ]);
  });

  it('keeps the chip that only counts a status, Not readable, out of the toggles', () => {
    const row = fixtureRow('missing-ref');
    const markup = renderToStaticMarkup(
      <CompositeResourceListView rows={[{ ...row, id: 'a', status: 'not-readable' }, { ...row, id: 'b', status: 'unknown' }]} />
    );
    const summary = /<div[^>]*role="group"[^>]*>(.*?)<\/div>/s.exec(markup)?.[1] ?? '';

    expect(summary.match(/<button\b/g)).toHaveLength(4);
    expect(textOf(summary)).toContain('1 Not readable');
    expect(textOf(summary)).toContain('1 Unknown');
  });

  it('offers a search field and kind and namespace lists whose options come from the rows', () => {
    const rows = variedRows();
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={rows} />);
    const text = textOf(markup);

    // One field, of type search, named for assistive technology.
    const search = /<input[^>]*>/.exec(markup)?.[0] ?? '';
    expect(markup.match(/<input\b/g)).toHaveLength(1);
    expect(search).toContain('type="search"');
    expect(search).toContain('aria-label="Search composite resources"');
    expect(search).toContain('placeholder="Search by name, kind, namespace, or reason..."');
    expect(search).toContain('value=""');
    expect(optionsOf(markup, 'Filter by kind')).toEqual(['All kinds', 'App', 'Bucket', 'PostgreSQL']);
    expect(optionsOf(markup, 'Filter by namespace')).toEqual(['All namespaces', 'demo', 'team-a', 'team-b']);
    // Nothing is selected and nothing is typed: no counter and no way to clear.
    expect(text).not.toContain('Showing');
    expect(text).not.toContain('Clear filters');
    // Each list opens on its "All" option, which is the first one.
    for (const select of markup.match(/<select\b.*?<\/select>/gs) ?? []) {
      expect(select.match(/<option[^>]*selected[^>]*>[^<]*/g)).toEqual([expect.stringMatching(/^<option value="" selected="">All (kinds|namespaces)$/)]);
    }
  });

  it('counts the rows shown and offers to clear the filters while any is active', () => {
    const active: CompositeRowFilter = { query: '', kind: 'Bucket', namespace: '', status: 'all' };
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={variedRows()} initialFilter={active} />);
    const text = textOf(markup);

    expect(text).toContain('Showing 2 of 5');
    expect(markup).toContain('aria-live="polite"');
    expect(text.split('Clear filters')).toHaveLength(2);
    expect(optionsOf(markup, 'Filter by kind')).toEqual(['All kinds', 'App', 'Bucket', 'PostgreSQL']);
    const body = /<tbody>(.*?)<\/tbody>/s.exec(markup)?.[1] ?? '';
    expect(body.match(/<tr>/g)).toHaveLength(2);
    expect(body).toContain('assets');
    expect(body).toContain('logs');
    expect(body).not.toContain('demo-app');
  });

  it('shows the search text in its field', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={variedRows()} initialFilter={{ query: 'team-b', kind: '', namespace: '', status: 'all' }} />);
    const search = /<input[^>]*>/.exec(markup)?.[0] ?? '';

    expect(search).toContain('value="team-b"');
    expect(textOf(markup)).toContain('Showing 2 of 5');
  });

  it('says that no row matches the filters, with a way to clear them, when rows exist but the filters hide them all', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={variedRows()} initialFilter={{ query: 'nothing-like-this', kind: '', namespace: '', status: 'all' }} />);
    const text = textOf(markup);

    expect(text).toContain('Showing 0 of 5');
    expect(text).toContain('No composite resources match the current filters.');
    expect(text).not.toContain('No composite resources found.');
    expect(text.split('Clear filters')).toHaveLength(3);
  });

  it('offers no filters when the cluster has no composite resource', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={[]} />);

    expect(markup).not.toContain('type="search"');
    expect(markup).not.toContain('<select');
    expect(textOf(markup)).toContain('No composite resources found.');
  });

  it('reads a selected kind or namespace the rows no longer contain as every kind or namespace', () => {
    const markup = renderToStaticMarkup(<CompositeResourceListView rows={[fixtureRow('healthy')]} initialFilter={{ query: '', kind: 'Bucket', namespace: 'gone', status: 'all' }} />);
    const body = /<tbody>(.*?)<\/tbody>/s.exec(markup)?.[1] ?? '';

    expect(body).toContain('demo-app');
    expect(optionsOf(markup, 'Filter by kind')).toEqual(['All kinds', 'App']);
    expect(textOf(markup)).not.toContain('Showing');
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
