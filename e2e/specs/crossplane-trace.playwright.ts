import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * The plugin, end to end, against the environment of `e2e/setup.sh`: a kind
 * cluster with Crossplane v2.5.0 and three composite resources, and Headlamp
 * `0.45.0` or `0.46.0` with the packaged plugin (see `e2e/README.md`).
 *
 * Each test opens a page the way a user reaches it and reads what the plugin
 * shows by role, name and text, so the specs do not break on a style change.
 * The one exception is Headlamp's own map, whose sources are listed behind a
 * Material UI chip and whose nodes are drawn by react-flow: those selectors
 * are Headlamp's, not the plugin's.
 *
 * The plugin is expected to discover the composite kinds from the cluster's
 * definitions by itself; the names below are the ones `e2e/manifests/` fixes.
 */

/** The composites of `e2e/manifests/composites.yaml` and the definitions of `e2e/manifests/xrds.yaml`. */
const GROUP = 'trace.example.io';
const VERSION = 'v1alpha1';
/** The kind of the `Namespaced` definition. */
const NAMESPACED_KIND = 'App';
/** The kind of the `Cluster` definition. */
const CLUSTER_KIND = 'ClusterApp';
/** The namespace the two `App` composites are in. */
const NAMESPACE = 'crossplane-e2e';
/** The namespace the `ClusterApp` composite composes its ConfigMap in. */
const MISSING_REF_NAMESPACE = 'crossplane-e2e-missing';
const HEALTHY = 'app-healthy';
const FAILING = 'app-failing';
const MISSING_REF = 'clusterapp-missing-ref';

/** The plugin's list page, without the `/c/<cluster>` prefix Headlamp adds. */
const LIST_PATH = '/crossplane';
/** Headlamp's map page, on the same prefix. */
const MAP_PATH = '/map';

/** The plugin's trace route, `/crossplane/trace/:group/:version/:kind/:namespace/:name`, of one composite. */
function tracePath(kind: string, namespace: string, name: string): string {
  return [LIST_PATH, 'trace', GROUP, VERSION, kind, namespace, name].map(encodeURIComponent).join('/');
}

/** The list's row of one composite: the row announces what it traces. */
function rowOf(page: Page, kind: string, name: string): Locator {
  return page.getByRole('link', { name: `Trace ${kind} ${name} in namespace` });
}

/** The callout at the top of a trace, which names the root cause. */
function rootCauseCallout(page: Page): Locator {
  return page.getByRole('alert', { name: 'Root cause' });
}

/**
 * The tree item of one object in a trace: the item that holds the card named
 * `<kind>/<name>`. `name` is matched as a prefix, so a composed resource is
 * found by its composite's name, which it starts with.
 */
function treeNode(page: Page, compositeKind: string, compositeName: string, kind: string, name: string): Locator {
  const tree = page.getByRole('list', { name: `Trace of ${compositeKind} ${compositeName}`, exact: true });
  return tree.getByText(`${kind}/${name}`).locator('xpath=ancestor::li[1]').first();
}

/**
 * Opens a page of the cluster and waits for Headlamp to be on it.
 *
 * The cluster is `HEADLAMP_CLUSTER` when it is set. Otherwise Headlamp names
 * it: with the single cluster of the e2e environment, `/` opens on the
 * cluster's pages under `/c/<cluster>/`, which the function reads from the
 * address bar. Set `HEADLAMP_CLUSTER` when Headlamp has more than one cluster.
 */
async function open(page: Page, path: string): Promise<void> {
  let prefix = '';
  if (process.env.HEADLAMP_CLUSTER) {
    prefix = `/c/${encodeURIComponent(process.env.HEADLAMP_CLUSTER)}`;
  } else {
    await page.goto('/');
    await expect(page).toHaveURL(/\/c\/[^/?#]+/, { timeout: 60_000 });
    prefix = new URL(page.url()).pathname.match(/^\/c\/[^/?#]+/)?.[0] ?? '';
  }
  await page.goto(`${prefix}${path}`);
}

/**
 * Headlamp's list of map sources, opened. The chip with the filter icon
 * above the graph opens it; it is the first chip of the map's controls.
 */
async function openMapSources(page: Page): Promise<Locator> {
  await page.locator('.MuiChip-root', { has: page.locator('svg') }).first().click();
  const popover = page.locator('.MuiPopover-paper');
  await expect(popover).toBeVisible();
  return popover;
}

/** Opens every group of the map, by clicking the button a user clicks to expand one. A group starts collapsed. */
async function expandMapGroups(page: Page): Promise<void> {
  for (const group of await page.locator('.react-flow__node.parent').all()) {
    const button = group.getByRole('button').first();
    if (await button.isVisible()) {
      await button.click();
    }
  }
}

/** Waits for a map node whose text contains `text`, opening the groups that may hide it while it is not there. */
async function expectMapNode(page: Page, text: string): Promise<void> {
  const node = page.locator('.react-flow__node', { hasText: text }).first();
  for (let attempt = 0; attempt < 3 && !(await node.isVisible()); attempt++) {
    await node.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
    if (!(await node.isVisible())) {
      await expandMapGroups(page);
    }
  }
  await expect(node).toBeVisible();
}

test.describe('the composite resource list', () => {
  test('lists the three composites worst-first: the missing reference, then the failing one, then the healthy one', async ({ page }) => {
    await open(page, LIST_PATH);
    await expect(page.getByRole('heading', { level: 2, name: 'Crossplane Composite Resources' })).toBeVisible();

    const rows = page.locator('table tbody tr');
    await expect(rows).toHaveCount(3);

    // The composite whose ConfigMap was deleted sorts first: a missing reference is the worst status.
    const missing = rows.nth(0);
    await expect(missing).toHaveAccessibleName(/^Trace ClusterApp clusterapp-missing-ref in namespace/);
    await expect(missing.locator('[data-status="missing"]')).toBeVisible();
    await expect(missing).toContainText(`ConfigMap/${MISSING_REF}`);

    // Then the composite whose Deployment cannot pull its image.
    const failing = rows.nth(1);
    await expect(failing).toHaveAccessibleName(`Trace ${NAMESPACED_KIND} ${FAILING} in namespace ${NAMESPACE}`);
    await expect(failing.locator('[data-status="failing"]')).toBeVisible();
    // A composed resource is named after its composite, with a generated suffix.
    await expect(failing).toContainText(`Deployment/${FAILING}-`);

    // The composite whose resources are all Ready is last.
    const healthy = rows.nth(2);
    await expect(healthy).toHaveAccessibleName(`Trace ${NAMESPACED_KIND} ${HEALTHY} in namespace ${NAMESPACE}`);
    await expect(healthy.locator('[data-status="ready"]')).toBeVisible();

    // The header counts the same three.
    const summary = page.getByRole('group', { name: 'Composite resources by status' });
    await expect(summary.getByText('Total 3')).toBeVisible();
    await expect(summary.getByText('1 Missing')).toBeVisible();
    await expect(summary.getByText('1 Failing')).toBeVisible();
    await expect(summary.getByText('1 Ready')).toBeVisible();
  });

  test('lists composites of a Namespaced definition and of a Cluster definition', async ({ page }) => {
    await open(page, LIST_PATH);

    // The filters offer what the list found: both kinds, and the one namespace a composite is in.
    await expect(page.getByRole('combobox', { name: 'Filter by kind' }).locator('option')).toHaveText([
      'All kinds',
      NAMESPACED_KIND,
      CLUSTER_KIND,
    ]);
    await expect(page.getByRole('combobox', { name: 'Filter by namespace' }).locator('option')).toHaveText([
      'All namespaces',
      NAMESPACE,
    ]);

    // A namespaced composite shows its namespace; a cluster-scoped one has none to show.
    await expect(rowOf(page, NAMESPACED_KIND, HEALTHY).locator('td').nth(1)).toHaveText(NAMESPACE);
    await expect(rowOf(page, CLUSTER_KIND, MISSING_REF).locator('td').nth(1)).toHaveText('');
  });
});

test.describe('the trace of the failing composite', () => {
  test('names the failing Deployment as the root cause, in the callout and in the tree', async ({ page }) => {
    await open(page, tracePath(NAMESPACED_KIND, NAMESPACE, FAILING));
    await expect(page.getByRole('heading', { level: 2, name: `${NAMESPACED_KIND}/${FAILING}` })).toBeVisible();

    // The callout names the deepest resource that is not ready, as Failing.
    const callout = rootCauseCallout(page);
    await expect(callout).toBeVisible();
    await expect(callout.locator('[data-status="failing"]')).toBeVisible();
    await expect(callout).toContainText(`Deployment/${FAILING}-`);
    await expect(callout).toContainText(`in namespace ${NAMESPACE}`);

    // The tree marks the same resource as the root cause.
    const deployment = treeNode(page, NAMESPACED_KIND, FAILING, 'Deployment', `${FAILING}-`);
    await expect(deployment).toHaveAttribute('data-status', 'failing');
    await expect(deployment).toContainText('Root cause');
  });
});

test.describe('the trace of the composite with a missing reference', () => {
  test('shows the deleted ConfigMap as Missing, in the callout and in the tree', async ({ page }) => {
    // A user reaches the trace from the composite's row in the list.
    await open(page, LIST_PATH);
    await rowOf(page, CLUSTER_KIND, MISSING_REF).click();
    await expect(page).toHaveURL(/\/crossplane\/trace\//);
    await expect(page.getByRole('heading', { level: 2, name: `${CLUSTER_KIND}/${MISSING_REF}` })).toBeVisible();

    const callout = rootCauseCallout(page);
    await expect(callout).toBeVisible();
    await expect(callout.locator('[data-status="missing"]')).toBeVisible();
    await expect(callout).toContainText(`ConfigMap/${MISSING_REF}`);
    await expect(callout).toContainText(`in namespace ${MISSING_REF_NAMESPACE}`);

    const configMap = treeNode(page, CLUSTER_KIND, MISSING_REF, 'ConfigMap', MISSING_REF);
    await expect(configMap).toHaveAttribute('data-status', 'missing');
    await expect(configMap).toContainText('Root cause');
  });
});

test.describe("Headlamp's map", () => {
  test('lists the Crossplane source as enabled and selectable, and draws the composite resources', async ({ page }) => {
    await open(page, MAP_PATH);

    // The source is in Headlamp's list of map sources, enabled: a source without
    // a contrary setting is selected by default.
    const sources = await openMapSources(page);
    const label = sources.getByText('Crossplane', { exact: true });
    // A source may sit in a group of sources, which starts collapsed: open the groups.
    for (const group of await sources.locator('[role="button"]').all()) {
      await group.click();
    }
    await expect(label).toBeVisible();
    const checkbox = label.locator('..').getByRole('checkbox');
    await expect(checkbox).toBeChecked();

    // It is selectable: deselecting it, and selecting it again, both take.
    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(sources).toBeHidden();

    // With the source selected, the map draws each composite and what they compose.
    for (const name of [HEALTHY, FAILING, MISSING_REF]) {
      await expectMapNode(page, name);
    }
    await expectMapNode(page, `${FAILING}-`);
  });
});
