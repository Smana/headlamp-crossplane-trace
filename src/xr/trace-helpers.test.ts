import { describe, expect, it } from 'vitest';
import type { K8sEvent } from '../trace/types';
import { formatTraceCommand, resourceDetailRoute, sortEventsNewestFirst } from './trace-helpers';

describe('formatTraceCommand', () => {
  it.each([
    ['a Namespaced composite', { kind: 'Composite', name: 'demo', namespace: 'demo' }, 'crossplane resource trace Composite/demo -n demo'],
    ['a Cluster composite', { kind: 'ClusterComposite', name: 'demo' }, 'crossplane resource trace ClusterComposite/demo'],
  ])('names the Crossplane v2.5 command for %s', (_case, ref, command) => {
    expect(formatTraceCommand(ref)).toBe(command);
  });

  it('leaves the reference it reads alone', () => {
    const ref = { kind: 'Composite', name: 'demo', namespace: 'demo' };
    const before = JSON.stringify(ref);
    formatTraceCommand(ref);
    expect(JSON.stringify(ref)).toBe(before);
  });
});

describe('resourceDetailRoute', () => {
  it.each([
    ['a core kind in a namespace', { apiVersion: 'v1', kind: 'Service', name: 'demo', namespace: 'demo' }, undefined, '/demo/services/demo'],
    ['a core kind without a cluster, cluster-scoped', { apiVersion: 'v1', kind: 'Namespace', name: 'demo' }, undefined, '/namespaces/demo'],
    ['a kind already plural', { apiVersion: 'v1', kind: 'Endpoints', name: 'demo', namespace: 'demo' }, 'minikube', '/c/minikube/demo/endpoints/demo'],
    ['an apps kind', { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo', namespace: 'demo' }, 'minikube', '/c/minikube/demo/deployments/demo'],
    ['a kind whose plural changes', { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', name: 'demo', namespace: 'demo' }, 'minikube', '/c/minikube/demo/networkpolicies/demo'],
    ['a namespaced custom resource', { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', name: 'demo', namespace: 'demo' }, 'minikube', '/c/minikube/demo/httproutes.gateway.networking.k8s.io/demo'],
    ['a cluster-scoped custom resource', { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GatewayClass', name: 'demo' }, 'minikube', '/c/minikube/gatewayclasses.gateway.networking.k8s.io/demo'],
  ])('builds the Headlamp detail route of %s', (_case, ref, cluster, route) => {
    expect(resourceDetailRoute(ref, cluster)).toBe(route);
  });

  it('encodes the cluster, the namespace and the name, and leaves the dots of a group', () => {
    const route = resourceDetailRoute({ apiVersion: 'example.org/v1', kind: 'Widget', name: 'a/b c', namespace: 'team one' }, 'team/a+b');
    expect(route).toBe('/c/team%2Fa%2Bb/team%20one/widgets.example.org/a%2Fb%20c');
  });

  it('leaves the reference it reads alone', () => {
    const ref = { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo', namespace: 'demo' };
    const before = JSON.stringify(ref);
    resourceDetailRoute(ref, 'minikube');
    expect(JSON.stringify(ref)).toBe(before);
  });
});

function event(name: string, type: string, times: Pick<K8sEvent, 'lastTimestamp' | 'eventTime' | 'firstTimestamp'> = {}): K8sEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name, namespace: 'demo' },
    involvedObject: { kind: 'Deployment', name: 'demo', namespace: 'demo' },
    type,
    reason: name,
    message: `${type} event ${name}`,
    ...times,
  };
}

describe('sortEventsNewestFirst', () => {
  it('returns every event type, Normal and Warning alike, newest first', () => {
    const events = [
      event('normal-first', 'Normal', { lastTimestamp: '2026-12-15T10:00:00Z' }),
      event('warning-latest', 'Warning', { lastTimestamp: '2026-12-15T10:30:00Z' }),
      event('normal-middle', 'Normal', { lastTimestamp: '2026-12-15T10:15:00Z' }),
    ];
    const sorted = sortEventsNewestFirst(events);
    expect(sorted.map((entry) => [entry.type, entry.reason])).toEqual([
      ['Warning', 'warning-latest'],
      ['Normal', 'normal-middle'],
      ['Normal', 'normal-first'],
    ]);
    expect(sorted).toHaveLength(events.length);
  });

  it('orders by lastTimestamp, then eventTime, then firstTimestamp when the earlier ones are absent', () => {
    const events = [
      event('first-timestamp', 'Normal', { firstTimestamp: '2026-12-15T10:50:00Z' }),
      event('event-time', 'Normal', { eventTime: '2026-12-15T10:40:00Z' }),
      event('last-timestamp', 'Normal', { lastTimestamp: '2026-12-15T10:30:00Z' }),
      event('last-wins-over-later-event-time', 'Normal', { lastTimestamp: '2026-12-15T10:20:00Z', eventTime: '2026-12-15T10:45:00Z' }),
    ];
    expect(sortEventsNewestFirst(events).map((entry) => entry.reason)).toEqual([
      'first-timestamp',
      'event-time',
      'last-timestamp',
      'last-wins-over-later-event-time',
    ]);
  });

  it('puts an event without any timestamp last and keeps the order of events with the same time', () => {
    const events = [
      event('no-time', 'Warning'),
      event('same-b', 'Normal', { lastTimestamp: '2026-12-15T10:00:00Z' }),
      event('same-a', 'Warning', { lastTimestamp: '2026-12-15T10:00:00Z' }),
    ];
    expect(sortEventsNewestFirst(events).map((entry) => entry.reason)).toEqual(['same-b', 'same-a', 'no-time']);
  });

  it('returns a new array and leaves the input as it was', () => {
    const events = [
      event('older', 'Normal', { lastTimestamp: '2026-12-15T10:00:00Z' }),
      event('newer', 'Warning', { lastTimestamp: '2026-12-15T10:30:00Z' }),
    ];
    const before = JSON.stringify(events);
    const sorted = sortEventsNewestFirst(events);
    expect(sorted).not.toBe(events);
    expect(events.map((entry) => entry.reason)).toEqual(['older', 'newer']);
    expect(JSON.stringify(events)).toBe(before);
  });

  it('gives an empty array for an empty one', () => {
    expect(sortEventsNewestFirst([])).toEqual([]);
  });
});
