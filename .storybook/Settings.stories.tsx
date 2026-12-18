import type { Decorator, Meta, StoryObj } from '@storybook/react-vite';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { MemoryRouter } from 'react-router-dom';
import { createObjectCache } from '../src/data/cache';
import { rowOf, type CompositeResourceRow } from '../src/data/useCompositeResources';
import { CompositeResourceListView } from '../src/xr/list';
import type { K8sCondition, K8sObject } from '../src/trace/types';
import { CrossplaneSettings } from '../src/integrations/settings';

/** A fixed clock, so the ages and the `Stuck` threshold of a story never change. */
const NOW = Date.parse('2026-12-15T12:00:00Z');

/** Renders the story on its route: the filters of the list live in the URL. */
const withRouter: Decorator = (Story, context) => (
  <MemoryRouter initialEntries={[context.parameters.router?.initialEntry ?? '/crossplane']}>
    <Story />
  </MemoryRouter>
);

/** Renders the story under Headlamp's own MUI theme, as its page does. */
const withHeadlampTheme: Decorator = (Story, context) => {
  const scheme = context.parameters.theme?.scheme ?? 'light';
  return <ThemeProvider theme={createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme)}>{Story()}</ThemeProvider>;
};

const meta = {
  title: 'Crossplane Trace/Settings',
  component: CrossplaneSettings,
  decorators: [withRouter, withHeadlampTheme],
} satisfies Meta<typeof CrossplaneSettings>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The settings as Headlamp's page holds them before anything is saved. */
export const Default: Story = {
  args: { data: { stuckThresholdMinutes: 10, hideReadyByDefault: false } },
};

export const DefaultDark: Story = {
  ...Default,
  parameters: { theme: { scheme: 'dark' } },
};

/** The settings after a user lowered the threshold to one minute and turned hiding on. */
export const Changed: Story = {
  args: { data: { stuckThresholdMinutes: 1, hideReadyByDefault: true } },
};

const SYNCED = { type: 'Synced', status: 'True', reason: 'ReconcileSuccess', lastTransitionTime: '2026-12-15T09:05:00Z' };
const READY = { type: 'Ready', status: 'True', reason: 'Available', lastTransitionTime: '2026-12-15T09:05:00Z' };
const CREATING = { type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: '2026-12-15T11:57:00Z' };

/** A composite resource with the conditions given, evaluated as the list's data layer evaluates it. */
function row(name: string, namespace: string, conditions: K8sCondition[]): CompositeResourceRow {
  const object: K8sObject = {
    apiVersion: 'app.example.org/v1',
    kind: 'App',
    metadata: { name, namespace, creationTimestamp: '2026-12-15T09:00:00Z', uid: `uid-${name}` },
    status: { conditions },
  };
  return rowOf(object, NOW, createObjectCache());
}

export const ListHidingReady: Story = {
  render: () => (
    <>
      <CrossplaneSettings data={{ stuckThresholdMinutes: 10, hideReadyByDefault: true }} />
      <CompositeResourceListView
        rows={[row('demo-app', 'demo', [SYNCED, CREATING]), row('demo-app-healthy', 'demo', [SYNCED, READY])]}
        now={() => NOW}
        hideReadyByDefault
      />
    </>
  ),
};
