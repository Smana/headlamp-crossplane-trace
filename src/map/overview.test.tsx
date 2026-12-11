import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { MapGraphOverview } from './overview';
import { buildMapGraph } from './source';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = new URL('../../fixtures/', import.meta.url);

/** Loads a fixture the way `src/trace/rollup.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(new URL(file, FIXTURES_DIR), 'utf8')) as Fixture;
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

describe('MapGraphOverview', () => {
  it('counts the nodes, edges and statuses of a healthy graph', () => {
    const markup = markupOf('healthy.json');

    expect(markup).toContain('5 nodes');
    expect(markup).toContain('4 edges');
    expect(markup).toContain('ready');
    expect(markup).toContain('App/demo-app');
    expect(markup).toContain('Service/demo-app');
    expect(markup).not.toContain('failing');
  });

  it('shows the failing nodes with their reason and message', () => {
    const markup = markupOf('failing-managed.json');

    expect(markup).toContain('failing');
    expect(markup).toContain('Deployment/demo-app');
    expect(markup).toContain('Failed: Failed to pull image');
  });

  it('shows a missing reference as not found, and the load notices', () => {
    const markup = markupOf('missing-ref.json', new Set(), ['Could not list events: forbidden']);

    expect(markup).toContain('HTTPRoute/demo-app');
    expect(markup).toContain('missing');
    expect(markup).toContain('not found');
    expect(markup).toContain('NotFound');
    expect(markup).toContain('Could not list events: forbidden');
  });

  it('shows an unreadable reference as not readable', () => {
    const markup = markupOf('missing-ref.json', new Set(['gateway.networking.k8s.io/v1/HTTPRoute/demo/demo-app']));

    expect(markup).toContain('not-readable');
    expect(markup).toContain('not readable');
    expect(markup).toContain('RBAC');
  });
});
