import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { BASE_HEIGHT, CANVAS_PADDING, NODE_WIDTH, ROW_GAP, bezierPath, layoutGraph, type GraphLayout } from './layout';
import { buildMapGraph, type CrossplaneMapGraph, type CrossplaneMapNode } from './source';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function graphOf(file: string): CrossplaneMapGraph {
  const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures', file), 'utf8')) as Fixture;
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return buildMapGraph([rollup(buildTrace(root, fixture.objects, fixture.events))]);
}

function node(id: string, kind = 'Thing'): CrossplaneMapNode {
  const [apiVersion, namespace, name] = id.split('/');
  return { id, apiVersion, kind, namespace, name, status: 'ready', ownStatus: 'ready', presence: 'present' };
}

/** A synthetic graph two levels deep, with a shared node and a second root. */
const synthetic: CrossplaneMapGraph = {
  nodes: [
    node('example.io/v1/ns/first', 'Composite'),
    node('example.io/v1/ns/left'),
    node('example.io/v1/ns/middle'),
    node('example.io/v1/ns/deep', 'Shared'),
    node('example.io/v1/ns/second', 'Composite'),
    node('example.io/v1/ns/other'),
  ],
  edges: [
    { id: 'a', source: 'example.io/v1/ns/first', target: 'example.io/v1/ns/left' },
    { id: 'b', source: 'example.io/v1/ns/first', target: 'example.io/v1/ns/middle' },
    { id: 'c', source: 'example.io/v1/ns/middle', target: 'example.io/v1/ns/deep' },
    { id: 'd', source: 'example.io/v1/ns/first', target: 'example.io/v1/ns/deep' },
    { id: 'e', source: 'example.io/v1/ns/second', target: 'example.io/v1/ns/other' },
  ],
};

const heightOf = () => BASE_HEIGHT;

function overlap(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function expectClean(layout: GraphLayout): void {
  for (const [index, box] of layout.nodes.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(CANVAS_PADDING);
    expect(box.y).toBeGreaterThanOrEqual(CANVAS_PADDING);
    expect(box.x + box.width).toBeLessThanOrEqual(layout.width - CANVAS_PADDING + 0.01);
    expect(box.y + box.height).toBeLessThanOrEqual(layout.height - CANVAS_PADDING + 0.01);
    for (const other of layout.nodes.slice(index + 1)) {
      expect(overlap(box, other)).toBe(false);
    }
  }
}

describe('layoutGraph', () => {
  it.each(['healthy.json', 'failing-managed.json', 'missing-ref.json'])('places the graph of %s without overlap', (file) => {
    const graph = graphOf(file);
    const layout = layoutGraph(graph, heightOf);

    expect(layout.nodes.map((box) => box.id)).toEqual(graph.nodes.map((node) => node.id));
    expect(layout.edges).toHaveLength(graph.edges.length);
    expectClean(layout);
    // The composite is alone on the left; its children are stacked to its right.
    const root = layout.nodes[0];
    const children = layout.nodes.slice(1);
    expect(root.depth).toBe(0);
    expect(children.every((box) => box.depth === 1 && box.x > root.x)).toBe(true);
    const center = (box: (typeof layout.nodes)[number]) => box.y + box.height / 2;
    const mean = children.reduce((sum, box) => sum + center(box), 0) / children.length;
    expect(center(root)).toBeCloseTo(mean, 2);
  });

  it('lays a graph out by the longest path from a root, with parents centred on their children', () => {
    const layout = layoutGraph(synthetic, heightOf);
    const byId = new Map(layout.nodes.map((box) => [box.id, box]));
    const x = (id: string) => byId.get(id)?.x ?? 0;

    expect(x('example.io/v1/ns/first')).toBe(x('example.io/v1/ns/second'));
    expect(x('example.io/v1/ns/deep')).toBeGreaterThan(x('example.io/v1/ns/middle'));
    expect(byId.get('example.io/v1/ns/deep')?.depth).toBe(2);
    expectClean(layout);
  });

  it('keeps a column in order and a gap between its nodes when parents pull towards the same children', () => {
    const busy: CrossplaneMapGraph = {
      nodes: [
        node('e/v1/ns/a', 'Composite'),
        node('e/v1/ns/b', 'Composite'),
        node('e/v1/ns/c', 'Composite'),
        node('e/v1/ns/kid'),
      ],
      edges: [
        { id: '1', source: 'e/v1/ns/a', target: 'e/v1/ns/kid' },
        { id: '2', source: 'e/v1/ns/b', target: 'e/v1/ns/kid' },
        { id: '3', source: 'e/v1/ns/c', target: 'e/v1/ns/kid' },
      ],
    };
    const layout = layoutGraph(busy, heightOf);
    const column = layout.nodes.slice(0, 3);

    expect(column.map((box) => box.id)).toEqual(['e/v1/ns/a', 'e/v1/ns/b', 'e/v1/ns/c']);
    expect(column[1].y - column[0].y).toBeGreaterThanOrEqual(BASE_HEIGHT + ROW_GAP);
    expectClean(layout);
  });

  it('respects the height of each node', () => {
    const graph = graphOf('failing-managed.json');
    const layout = layoutGraph(graph, (node) => (node.status === 'failing' ? BASE_HEIGHT + 22 : BASE_HEIGHT));

    expect(layout.nodes.filter((box) => box.height === BASE_HEIGHT + 22)).toHaveLength(2);
    expectClean(layout);
  });

  it('is deterministic, pure, and copes with a cycle and with an edge to an unknown node', () => {
    const before = JSON.stringify(synthetic);
    expect(layoutGraph(synthetic, heightOf)).toEqual(layoutGraph(synthetic, heightOf));
    expect(JSON.stringify(synthetic)).toBe(before);

    const cycle: CrossplaneMapGraph = {
      nodes: [node('e/v1/ns/a'), node('e/v1/ns/b')],
      edges: [
        { id: '1', source: 'e/v1/ns/a', target: 'e/v1/ns/b' },
        { id: '2', source: 'e/v1/ns/b', target: 'e/v1/ns/a' },
        { id: '3', source: 'e/v1/ns/a', target: 'e/v1/ns/gone' },
      ],
    };
    const layout = layoutGraph(cycle, heightOf);
    expect(layout.nodes).toHaveLength(2);
    expect(layout.edges).toHaveLength(2);
    expectClean(layout);
  });

  it('fits an empty graph', () => {
    expect(layoutGraph({ nodes: [], edges: [] }, heightOf)).toEqual({ nodes: [], edges: [], width: 16, height: 16 });
  });
});

describe('bezierPath', () => {
  it('curves from the right port of a node to the left port of the next column', () => {
    const from = { x: CANVAS_PADDING + NODE_WIDTH, y: 50 };
    const to = { x: from.x + 72, y: 90 };

    expect(bezierPath(from, to)).toBe(`M ${from.x} 50 C ${from.x + 36} 50, ${to.x - 36} 90, ${to.x} 90`);
  });
});
