<!-- Thanks for contributing. Keep one change per pull request. -->

## What this changes

<!-- What the change is, and the issue it closes, such as "Fixes #12". -->

## How it was verified

<!-- How you checked the change: commands run, a story, a cluster. -->

- [ ] `npm run tsc` passes
- [ ] `npm run lint` passes
- [ ] `npm run test` passes
- [ ] `npm run storybook-build` passes
- [ ] `npm run build` passes
- [ ] No composite kind or API group is hardcoded: nothing under `src/` names an XRD kind, and new logic is generic over Crossplane v2 `spec.crossplane.resourceRefs`
