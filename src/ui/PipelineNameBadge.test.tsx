import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { PIPELINE_RESOURCE_NAME_ANNOTATION } from '../trace/pipeline-name';
import type { K8sEvent, K8sObject, TraceNode } from '../trace/types';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { PIPELINE_NAME_TITLE, PipelineNameBadge } from './PipelineNameBadge';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures', file), 'utf8')) as Fixture;
}

const PIPELINE_NAME = 'storage-bucket';

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

/** The Deployment child of a trace of the healthy fixture; it carries `annotation` when given. */
function deploymentChild(annotation?: string): TraceNode {
  const fixture = loadFixture('healthy.json');
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error('fixtures/healthy.json has no composite resource');
  }
  const objects = fixture.objects.map((object) =>
    object.kind === 'Deployment' && annotation !== undefined
      ? {
          ...object,
          metadata: { ...object.metadata, annotations: { ...object.metadata.annotations, [PIPELINE_RESOURCE_NAME_ANNOTATION]: annotation } },
        }
      : object
  );
  const child = buildTrace(root, objects, fixture.events).children.find((candidate) => candidate.kind === 'Deployment');
  if (!child) {
    throw new Error('the trace has no Deployment child');
  }
  return child;
}

describe('PipelineNameBadge', () => {
  it('shows the pipeline resource name of a node that carries the annotation', () => {
    const { getByText, getByTitle } = renderWithTheme(<PipelineNameBadge node={deploymentChild(PIPELINE_NAME)} />);

    expect(getByText(PIPELINE_NAME)).toBeTruthy();
    // The chip is the one element that carries the explanation; its text is the name itself.
    const badge = getByTitle(PIPELINE_NAME_TITLE);
    expect(badge.textContent).toBe(PIPELINE_NAME);
  });

  it('accepts the cluster object itself', () => {
    const node = deploymentChild(PIPELINE_NAME);
    const { getByText } = renderWithTheme(<PipelineNameBadge node={node.object!} />);

    expect(getByText(PIPELINE_NAME)).toBeTruthy();
  });

  it.each([
    ['without the annotation', undefined],
    ['with an empty annotation', ''],
    ['with a whitespace annotation', '  '],
  ])('renders nothing for a node %s', (_, annotation) => {
    const { container, queryByTitle, queryByText } = renderWithTheme(<PipelineNameBadge node={deploymentChild(annotation)} />);

    expect(container.textContent).toBe('');
    expect(queryByTitle(PIPELINE_NAME_TITLE)).toBeNull();
    expect(queryByText(PIPELINE_NAME)).toBeNull();
  });

  it('renders nothing for a node whose object is missing', () => {
    const node = deploymentChild(PIPELINE_NAME);
    const missing: TraceNode = { ...node, presence: 'missing', object: undefined };
    const { container, queryByTitle } = renderWithTheme(<PipelineNameBadge node={missing} />);

    expect(container.textContent).toBe('');
    expect(queryByTitle(PIPELINE_NAME_TITLE)).toBeNull();
  });

  it.each(['light', 'dark'] as const)('reads in the %s theme, with its name as text', (scheme) => {
    const { getByTitle } = renderWithTheme(
      <ThemeProvider theme={headlampTheme(scheme)}>
        <PipelineNameBadge node={deploymentChild(PIPELINE_NAME)} />
      </ThemeProvider>,
      scheme
    );

    expect(getByTitle(PIPELINE_NAME_TITLE).textContent).toBe(PIPELINE_NAME);
  });
});
