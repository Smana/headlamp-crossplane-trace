import { describe, expect, it } from 'vitest';
import {
  REGISTER_FUNCTION_NAMES,
  detectCapabilities,
  hasRegisterDetailsViewSection,
  hasRegisterFunction,
  hasRegisterKindIcon,
  hasRegisterKubeObjectGlance,
  hasRegisterMapSource,
  hasRegisterPluginSettings,
  hasRegisterResourceRelationProvider,
  hasRegisterResourceTableColumnsProcessor,
} from './capabilities';

/** A registry with a function under every name of `REGISTER_FUNCTION_NAMES`. */
function fullRegistry(): Record<(typeof REGISTER_FUNCTION_NAMES)[number], () => void> {
  return {
    registerMapSource: () => {},
    registerKindIcon: () => {},
    registerKubeObjectGlance: () => {},
    registerDetailsViewSection: () => {},
    registerResourceTableColumnsProcessor: () => {},
    registerResourceRelationProvider: () => {},
    registerPluginSettings: () => {},
  };
}

/** Each `hasRegister*` function with the name it answers for. */
const DETECTORS = [
  ['hasRegisterMapSource', hasRegisterMapSource, 'registerMapSource'],
  ['hasRegisterKindIcon', hasRegisterKindIcon, 'registerKindIcon'],
  ['hasRegisterKubeObjectGlance', hasRegisterKubeObjectGlance, 'registerKubeObjectGlance'],
  ['hasRegisterDetailsViewSection', hasRegisterDetailsViewSection, 'registerDetailsViewSection'],
  [
    'hasRegisterResourceTableColumnsProcessor',
    hasRegisterResourceTableColumnsProcessor,
    'registerResourceTableColumnsProcessor',
  ],
  [
    'hasRegisterResourceRelationProvider',
    hasRegisterResourceRelationProvider,
    'registerResourceRelationProvider',
  ],
  ['hasRegisterPluginSettings', hasRegisterPluginSettings, 'registerPluginSettings'],
] as const;

describe('hasRegisterFunction', () => {
  it('is true when the registry has a function under the name', () => {
    expect(hasRegisterFunction(fullRegistry(), 'registerMapSource')).toBe(true);
    expect(hasRegisterFunction({ registerMapSource: () => {} }, 'registerMapSource')).toBe(true);
  });

  it('is false when the register function is missing', () => {
    expect(hasRegisterFunction({}, 'registerMapSource')).toBe(false);
    expect(hasRegisterFunction({ registerRoute: () => {} }, 'registerMapSource')).toBe(false);
  });

  it('is false when the member is not a function', () => {
    expect(hasRegisterFunction({ registerMapSource: 'yes' }, 'registerMapSource')).toBe(false);
    expect(hasRegisterFunction({ registerMapSource: null }, 'registerMapSource')).toBe(false);
    expect(hasRegisterFunction({ registerMapSource: {} }, 'registerMapSource')).toBe(false);
  });

  it('is false when there is no registry at all', () => {
    expect(hasRegisterFunction(undefined, 'registerMapSource')).toBe(false);
    expect(hasRegisterFunction(null, 'registerMapSource')).toBe(false);
  });
});

describe.each(DETECTORS)('%s', (name, has, registerName) => {
  it(`answers for ${registerName}`, () => {
    expect(name).toBe(`hasRegister${registerName.slice('register'.length)}`);
    expect(has({ [registerName]: () => {} })).toBe(true);
  });

  it('is true when the register function is present', () => {
    expect(has(fullRegistry())).toBe(true);
  });

  it('is false when the register function is missing', () => {
    expect(has({})).toBe(false);
    expect(has({ ...fullRegistry(), [registerName]: undefined })).toBe(false);
  });

  it('is false without a registry', () => {
    expect(has(undefined)).toBe(false);
    expect(has(null)).toBe(false);
  });
});

describe('REGISTER_FUNCTION_NAMES', () => {
  it('names the seven register functions the plugin gates on', () => {
    expect(REGISTER_FUNCTION_NAMES).toEqual([
      'registerMapSource',
      'registerKindIcon',
      'registerKubeObjectGlance',
      'registerDetailsViewSection',
      'registerResourceTableColumnsProcessor',
      'registerResourceRelationProvider',
      'registerPluginSettings',
    ]);
  });
});

describe('detectCapabilities', () => {
  it('is true for every register function a full registry offers', () => {
    expect(detectCapabilities(fullRegistry())).toEqual({
      registerMapSource: true,
      registerKindIcon: true,
      registerKubeObjectGlance: true,
      registerDetailsViewSection: true,
      registerResourceTableColumnsProcessor: true,
      registerResourceRelationProvider: true,
      registerPluginSettings: true,
    });
  });

  it('is false for every register function an empty registry lacks', () => {
    const capabilities = detectCapabilities({});
    expect(Object.keys(capabilities)).toEqual([...REGISTER_FUNCTION_NAMES]);
    expect(Object.values(capabilities).every((value) => value === false)).toBe(true);
  });

  it('tells a Headlamp with the map source but not the relation provider, as Headlamp 0.30 to 0.44 are', () => {
    const registry = { registerMapSource: () => {}, registerKindIcon: () => {} };
    expect(detectCapabilities(registry)).toMatchObject({
      registerMapSource: true,
      registerKindIcon: true,
      registerResourceRelationProvider: false,
    });
  });

  it('is false all over when there is no registry', () => {
    for (const registry of [undefined, null]) {
      expect(Object.values(detectCapabilities(registry)).every((value) => value === false)).toBe(true);
    }
  });
});
