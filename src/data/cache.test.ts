import { describe, expect, it } from 'vitest';
import type { K8sObject } from '../trace/types';
import { createObjectCache, keyOf } from './cache';

/** An object the API server has versioned. */
function object(uid: string, resourceVersion: string): K8sObject {
  return {
    apiVersion: 'apps.example.io/v1',
    kind: 'App',
    metadata: { name: 'demo-app', namespace: 'demo', uid, resourceVersion },
  };
}

describe('createObjectCache', () => {
  it('returns what was set for the same uid and resourceVersion, and nothing for another version', () => {
    const cache = createObjectCache<string>();
    cache.set('uid-1', '11', 'first');

    expect(cache.get('uid-1', '11')).toBe('first');
    expect(cache.get('uid-1', '12')).toBeUndefined();
    expect(cache.get('uid-2', '11')).toBeUndefined();
  });

  it('hands back the very value that was set, so a consumer can tell an unchanged object by identity', () => {
    const cache = createObjectCache<{ status: string }>();
    const row = { status: 'Ready' };
    cache.set('uid-1', '11', row);

    expect(cache.get('uid-1', '11')).toBe(row);
  });

  it('replaces the value of a version, and keeps other versions of the same object apart', () => {
    const cache = createObjectCache<string>();
    cache.set('uid-1', '11', 'first');
    cache.set('uid-1', '12', 'second');
    cache.set('uid-1', '11', 'again');

    expect(cache.get('uid-1', '11')).toBe('again');
    expect(cache.get('uid-1', '12')).toBe('second');
    expect(cache.size).toBe(2);
  });

  it('forgets one version of an object, and every version when no version is given', () => {
    const cache = createObjectCache<string>();
    cache.set('uid-1', '11', 'first');
    cache.set('uid-1', '12', 'second');
    cache.set('uid-2', '21', 'other');

    cache.invalidate('uid-1', '11');
    expect(cache.get('uid-1', '11')).toBeUndefined();
    expect(cache.get('uid-1', '12')).toBe('second');
    expect(cache.size).toBe(2);

    cache.invalidate('uid-1');
    expect(cache.get('uid-1', '12')).toBeUndefined();
    expect(cache.get('uid-2', '21')).toBe('other');
    expect(cache.size).toBe(1);
  });

  it('is unchanged by invalidating an object or a version it does not hold', () => {
    const cache = createObjectCache<string>();
    cache.set('uid-1', '11', 'first');

    cache.invalidate('uid-2');
    cache.invalidate('uid-1', '99');
    expect(cache.get('uid-1', '11')).toBe('first');
    expect(cache.size).toBe(1);
  });

  it('forgets everything on clear, and can be filled again', () => {
    const cache = createObjectCache<string>();
    cache.set('uid-1', '11', 'first');
    cache.set('uid-2', '21', 'other');

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get('uid-1', '11')).toBeUndefined();

    cache.set('uid-1', '11', 'back');
    expect(cache.get('uid-1', '11')).toBe('back');
  });

  it('starts empty and counts versions, not objects', () => {
    const cache = createObjectCache<number>();
    expect(cache.size).toBe(0);

    cache.set('uid-1', '11', 1);
    cache.set('uid-1', '12', 2);
    cache.set('uid-2', '21', 3);
    expect(cache.size).toBe(3);
  });
});

describe('keyOf', () => {
  it('is the uid and resourceVersion of the object', () => {
    expect(keyOf(object('uid-1', '11'))).toEqual({ uid: 'uid-1', resourceVersion: '11' });
  });

  it.each([
    ['no uid', { ...object('uid-1', '11'), metadata: { name: 'demo-app', namespace: 'demo', resourceVersion: '11' } }],
    ['an empty uid', object('', '11')],
    ['no resourceVersion', { ...object('uid-1', '11'), metadata: { name: 'demo-app', namespace: 'demo', uid: 'uid-1' } }],
    ['an empty resourceVersion', object('uid-1', '')],
    ['a numeric resourceVersion', { ...object('uid-1', '11'), metadata: { name: 'demo-app', namespace: 'demo', uid: 'uid-1', resourceVersion: 11 } }],
  ])('is undefined for an object with %s, which cannot be told apart from its other versions', (_case, unversioned) => {
    expect(keyOf(unversioned satisfies K8sObject)).toBeUndefined();
  });
});
