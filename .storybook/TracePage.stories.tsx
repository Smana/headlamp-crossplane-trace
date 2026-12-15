import type { Decorator, Meta, StoryObj } from '@storybook/react-vite';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import failingManaged from '../fixtures/failing-managed.json';
import healthy from '../fixtures/healthy.json';
import missingRef from '../fixtures/missing-ref.json';
import { buildTrace } from '../src/trace/build';
import { rollup, type TraceRollup } from '../src/trace/rollup';
import type { K8sEvent, K8sObject } from '../src/trace/types';
import { TraceView } from '../src/xr/trace';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

/** The rolled-up trace of the composite of a fixture. */
function traceOf(fixture: Fixture): TraceRollup {
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return rollup(buildTrace(root, fixture.objects, fixture.events));
}

/** Renders the story under Headlamp's own MUI theme, as its page does. */
const withHeadlampTheme: Decorator = (Story, context) => {
  const scheme = context.parameters.theme?.scheme ?? 'light';
  return <ThemeProvider theme={createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme)}>{Story()}</ThemeProvider>;
};

const meta = {
  title: 'Crossplane Trace/TracePage',
  component: TraceView,
  parameters: {
    layout: 'padded',
  },
  decorators: [withHeadlampTheme],
  argTypes: {
    onBack: { table: { disable: true } },
    onRefresh: { table: { disable: true } },
    nodeHref: { table: { disable: true } },
  },
} satisfies Meta<typeof TraceView>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Healthy: Story = {
  args: { trace: traceOf(healthy) },
};

/** The same trace on Headlamp's dark theme, with its Refresh button. */
export const HealthyDark: Story = {
  ...Healthy,
  args: { ...Healthy.args, onRefresh: () => {} },
  parameters: { theme: { scheme: 'dark' } },
};

export const FailingManaged: Story = {
  args: { trace: traceOf(failingManaged) },
};

/** The failing trace on Headlamp's dark theme, with its back button. */
export const FailingManagedDark: Story = {
  ...FailingManaged,
  args: { ...FailingManaged.args, onBack: () => {} },
  parameters: { theme: { scheme: 'dark' } },
};

export const MissingRef: Story = {
  args: { trace: traceOf(missingRef) },
};
