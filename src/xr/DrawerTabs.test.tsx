import { type ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { buildNodeCommands, extractPipelineSummary, formatNodeYaml, type ClusterObject, type NodeCommandRef } from './drawer-tabs';
import { CommandsTab, PipelineTab, YamlTab } from './DrawerTabs';

/** A deployment of a trace, with the `managedFields` the API server adds. */
const deployment: ClusterObject = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'demo-app',
    namespace: 'demo',
    uid: '6d3a5e0a-1b2c-4d5e-8f90-a1b2c3d4e5f6',
    creationTimestamp: '2026-12-10T13:14:15Z',
    managedFields: [{ manager: 'kubectl-client-side-apply', operation: 'Update' }],
  },
  spec: { replicas: 3 },
  status: { readyReplicas: 3 },
};

/** A connection secret whose payload must never reach the page. */
const secret: ClusterObject = {
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: {
    name: 'demo-secret',
    namespace: 'demo',
    annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"password":"c3VwZXJzZWNyZXQ="}}' },
    managedFields: [{ manager: 'crossplane', operation: 'Update' }],
  },
  type: 'Opaque',
  data: { username: 'dXNlcg==', password: 'c3VwZXJzZWNyZXQ=' },
  stringData: { token: 'plain-text-token' },
};

/** A Namespaced composite and the revision and functions its pipeline runs. */
const composite: ClusterObject = {
  apiVersion: 'platform.example.io/v1',
  kind: 'Platform',
  metadata: { name: 'demo-app', namespace: 'demo' },
  spec: {
    crossplane: {
      compositionRef: { name: 'platform-cluster' },
      compositionRevisionRef: { name: 'platform-cluster-9ab2bcf' },
      compositionUpdatePolicy: 'Manual',
    },
  },
};

const revision: ClusterObject = {
  apiVersion: 'apiextensions.crossplane.io/v1',
  kind: 'CompositionRevision',
  metadata: { name: 'platform-cluster-9ab2bcf' },
  spec: {
    revision: 7,
    pipeline: [{ functionRef: { name: 'patch-parameters', kind: 'ContainerFunction' } }, { step: { name: 'inline-echo', image: 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.4.0' } }, { functionRef: { name: 'create-buckets', kind: 'ContainerFunction' } }],
  },
};

const functions: ClusterObject[] = [
  {
    apiVersion: 'pkg.crossplane.io/v1',
    kind: 'Function',
    metadata: { name: 'patch-parameters' },
    spec: { package: 'xpkg.upbound.io/upbound/function-patch-and-transform:v0.5.0' },
    status: { resolvedPackage: 'xpkg.upbound.io/upbound/function-patch-and-transform@sha256:9ab2bcf', conditions: [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'True' }] },
  },
  {
    apiVersion: 'pkg.crossplane.io/v1',
    kind: 'Function',
    metadata: { name: 'create-buckets' },
    spec: { package: 'xpkg.upbound.io/upbound/function-go-templating@sha256:9ab2bcf' },
    status: { conditions: [{ type: 'Installed', status: 'True' }, { type: 'Healthy', status: 'False', reason: 'Crashing' }] },
  },
];

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

/** Renders `ui` under Headlamp's `scheme` theme, for a test to read with Testing Library's queries. */
function renderThemed(ui: ReactElement, scheme: ColorScheme) {
  return renderWithTheme(<ThemeProvider theme={headlampTheme(scheme)}>{ui}</ThemeProvider>, scheme);
}

/** The text of the YAML `YamlTab` shows. */
function yamlText(): string {
  return screen.getByRole('region', { name: 'Resource YAML' }).querySelector('pre')?.textContent ?? '';
}

const SCHEMES: ColorScheme[] = ['light', 'dark'];

describe('YamlTab', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(SCHEMES)('shows the object as YAML without managedFields in %s mode', (scheme) => {
    renderThemed(<YamlTab object={deployment} />, scheme);

    expect(yamlText()).toBe(formatNodeYaml(deployment));
    expect(yamlText()).toContain('kind: Deployment');
    expect(yamlText()).toContain('name: demo-app');
    expect(yamlText()).toContain('replicas: 3');
    expect(yamlText()).not.toContain('managedFields');
  });

  it.each(SCHEMES)('never shows a Secret\'s data or stringData, and says so, in %s mode', (scheme) => {
    renderThemed(<YamlTab object={secret} />, scheme);

    const yaml = yamlText();
    expect(yaml).toContain('kind: Secret');
    expect(yaml).toContain('name: demo-secret');
    expect(yaml).toContain('type: Opaque');
    expect(yaml).not.toMatch(/^\s*(data|stringData):/m);
    expect(yaml).not.toContain('dXNlcg==');
    expect(yaml).not.toContain('c3VwZXJzZWNyZXQ=');
    expect(yaml).not.toContain('plain-text-token');
    expect(yaml).not.toContain('managedFields');
    expect(screen.getByRole('note').textContent).toContain('Secret data is never shown');
  });

  it('does not offer the Secret notice for any other kind', () => {
    renderThemed(<YamlTab object={deployment} />, 'light');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('copies the exact YAML it shows', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderThemed(<YamlTab object={secret} />, 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Copy the YAML' }));
    await waitFor(() => expect(writeText.mock.calls).toEqual([[formatNodeYaml(secret)]]));
    expect(writeText.mock.calls[0][0]).not.toContain('c3VwZXJzZWNyZXQ=');
    const status = screen.getByRole('status', { name: 'Copy status' });
    await waitFor(() => expect(status.textContent).toBe('Copied to the clipboard.'));
  });

  it('says when the clipboard refuses, instead of pretending to have copied', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    renderThemed(<YamlTab object={deployment} />, 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Copy the YAML' }));
    expect((await screen.findByRole('status', { name: 'Copy status' })).textContent).toBe('The clipboard is not available: select the text and copy it.');
    expect(screen.getByRole('button', { name: 'Copy the YAML' }).textContent).toBe('Copy');
  });

  it('downloads the YAML it shows under the object\'s file name', () => {
    const onDownload = vi.fn();
    renderThemed(<YamlTab object={secret} onDownload={onDownload} />, 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(onDownload.mock.calls).toEqual([[formatNodeYaml(secret), 'secret.demo.demo-secret.yaml']]);
  });
});

describe('PipelineTab', () => {
  afterEach(cleanup);

  it.each(SCHEMES)('shows the composition, the revision, the update policy and every step in %s mode', (scheme) => {
    const summary = extractPipelineSummary(composite, revision, functions);
    renderThemed(<PipelineTab summary={summary} />, scheme);

    const pipeline = screen.getByRole('region', { name: 'Composition pipeline' });
    expect(within(pipeline).getAllByRole('term').map((term) => term.textContent)).toEqual(['Composition', 'Revision', 'Update policy']);
    expect(within(pipeline).getAllByRole('definition').map((definition) => definition.textContent)).toEqual(['platform-cluster', 'platform-cluster-9ab2bcf (revision 7)', 'Manual']);

    const steps = within(pipeline).getByRole('list', { name: 'Pipeline steps' });
    const items = within(steps).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-health'))).toEqual(['healthy', 'unknown', 'unhealthy']);
    expect(items[0].textContent).toContain('patch-parameters');
    expect(items[0].textContent).toContain('version v0.5.0');
    expect(items[0].textContent).toContain('Healthy');
    expect(items[1].textContent).toContain('inline-echo');
    expect(items[1].textContent).toContain('version v0.4.0');
    expect(items[1].textContent).toContain('Unknown');
    expect(items[2].textContent).toContain('create-buckets');
    expect(items[2].textContent).toContain('sha256:9ab2bcf');
    expect(items[2].textContent).toContain('Unhealthy');
  });

  it('names the function a step runs, and Crossplane\'s default update policy when the composite sets none', () => {
    renderThemed(
      <PipelineTab
        summary={{
          composition: 'platform-cluster',
          revisionName: 'platform-cluster-latest',
          steps: [{ name: 'patch-params', functionName: 'patch-parameters', version: 'v0.5.0', health: 'healthy' }],
        }}
      />,
      'light',
    );

    expect(screen.getByRole('region', { name: 'Composition pipeline' }).textContent).toContain('Update policyAutomatic (default)');
    // A step that runs a function of another name says which; one named after its function does not repeat it.
    const items = within(screen.getByRole('list', { name: 'Pipeline steps' })).getAllByRole('listitem');
    expect(within(items[0]).getByText('function patch-parameters')).not.toBeNull();
    expect(items).toHaveLength(1);
  });

  it('says what is not known rather than leaving a blank', () => {
    renderThemed(<PipelineTab summary={{ steps: [] }} />, 'light');

    const pipeline = screen.getByRole('region', { name: 'Composition pipeline' });
    expect(pipeline.textContent).toContain('Compositionnot known');
    expect(pipeline.textContent).toContain('Revisionnot known');
    expect(pipeline.textContent).toContain('No pipeline steps to show');
    expect(screen.queryByRole('list', { name: 'Pipeline steps' })).toBeNull();
  });
});

describe('CommandsTab', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const namespaced: NodeCommandRef = { kind: 'Platform', name: 'demo-app', namespace: 'demo', composite: true };
  const cluster: NodeCommandRef = { kind: 'ClusterPlatform', name: 'demo-app', namespace: '', composite: true };
  const composed: NodeCommandRef = { kind: 'Deployment', name: 'demo-app', namespace: 'demo' };

  /** The commands `CommandsTab` shows, each as its own text. */
  function shownCommands(): string[] {
    return within(screen.getByRole('list', { name: 'Commands for this resource' }))
      .getAllByRole('listitem')
      .map((item) => item.querySelector('code')?.textContent ?? '');
  }

  it.each([
    ['a Namespaced composite', namespaced, ['crossplane resource trace Platform/demo-app -n demo', 'kubectl describe Platform demo-app -n demo', 'kubectl get Platform demo-app -n demo -o yaml']],
    ['a Cluster composite', cluster, ['crossplane resource trace ClusterPlatform/demo-app', 'kubectl describe ClusterPlatform demo-app', 'kubectl get ClusterPlatform demo-app -o yaml']],
    ['a composed resource', composed, ['kubectl describe Deployment demo-app -n demo', 'kubectl get Deployment demo-app -n demo -o yaml']],
  ])('shows the exact commands for %s', (_case, node, commands) => {
    renderThemed(<CommandsTab node={node} />, 'light');

    expect(shownCommands()).toEqual(commands);
    expect(shownCommands()).toEqual(Object.values(buildNodeCommands(node)));
  });

  it.each(SCHEMES)('shows the exact commands for a Namespaced composite in %s mode', (scheme) => {
    renderThemed(<CommandsTab node={namespaced} />, scheme);
    expect(shownCommands()).toEqual(['crossplane resource trace Platform/demo-app -n demo', 'kubectl describe Platform demo-app -n demo', 'kubectl get Platform demo-app -n demo -o yaml']);
  });

  it('copies each command exactly', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderThemed(<CommandsTab node={cluster} />, 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Copy kubectl get ClusterPlatform demo-app -o yaml' }));
    await waitFor(() => expect(writeText.mock.calls).toEqual([['kubectl get ClusterPlatform demo-app -o yaml']]));
    const item = screen.getByRole('button', { name: 'Copy kubectl get ClusterPlatform demo-app -o yaml' }).closest('li');
    expect(item).not.toBeNull();
    await waitFor(() => expect(within(item as HTMLElement).getByRole('status', { name: 'Copy status' }).textContent).toBe('Copied to the clipboard.'));
    expect(shownCommands()).toContain('kubectl get ClusterPlatform demo-app -o yaml');
  });

  it('says when the clipboard refuses, instead of pretending to have copied', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    renderThemed(<CommandsTab node={namespaced} />, 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Copy crossplane resource trace Platform/demo-app -n demo' }));
    expect((await screen.findAllByRole('status', { name: 'Copy status' })).map((status) => status.textContent)).toEqual([
      'The clipboard is not available: select the text and copy it.',
      '',
      '',
    ]);
  });
});
