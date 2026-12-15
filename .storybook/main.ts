import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  // Paths are relative to this directory.
  stories: ['*.stories.@(ts|tsx)'],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  core: {
    disableTelemetry: true,
  },
  // The preview bundles React 18 and the plugin's views next to Storybook's
  // manager; its single iframe chunk is well over Vite's default 500 kB.
  viteFinal: async (config) => ({
    ...config,
    build: { ...config.build, chunkSizeWarningLimit: 1_500 },
  }),
};

export default config;
