# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - Unreleased

The first release that follows the v0.2 conventions of `AGENTS.md`: a pure trace and diagnosis
layer, the official Headlamp plugin toolchain, and a package you can install.

### Added

- Composite kinds with a `Cluster` scope are traced. A cluster composite's references carry a
  `namespace`, and each composed resource is looked up there (#57).
- A definition with the `LegacyCluster` scope is not traced; the list reports it in a notice (#57).
- A pure status model in `src/trace/status.ts`: Missing, Forbidden, Paused, Failing, Stuck,
  Progressing, Ready and Unknown, evaluated in that order, with a stale marker when
  `observedGeneration` is behind `metadata.generation` (#60).
- Packaging for Headlamp's plugin directory: `npm run package` builds
  `headlamp-crossplane-trace-<version>.tar.gz`, and `scripts/checksum.sh` computes and verifies
  its SHA-256 (#67).
- Artifact Hub metadata: `artifacthub-repo.yml` and `artifacthub-pkg.yml` (#67).
- Dependency update configuration in `renovate.json` for `@kinvolk/headlamp-plugin`, Node.js,
  GitHub Actions and the other development dependencies (#67).
- This changelog (#67).

### Changed

- The build uses the official `@kinvolk/headlamp-plugin` 0.14 toolchain: React 18, Node 24 and
  the toolchain's own Vite and Vitest configuration. There is no custom Vite config any more (#62).
- The install instructions in the README extract the tarball to
  `<plugins>/headlamp-crossplane-trace/main.js`, the path Headlamp loads. The earlier
  `dist/main.js` path made Headlamp skip the plugin (#67).

### Fixed

- `src/trace/status.test.ts` loads its fixtures through `import.meta.dirname`, so it runs from
  any working directory (#65).

The v0.1 releases predate this file. Their sections are reconstructed from the pull requests of
that time, so the dates are approximate.

## [0.1.3] - 2025

### Added

- A search box and kind, namespace and status filters on the composite resource list (#49).
- The CNCF Crossplane icon on the sidebar entry, registered through Iconify (#50).

### Changed

- README screenshots refreshed from a live Headlamp v0.1.3 (#51).

## [0.1.2] - 2025

### Added

- An SVG topology diagram rendered inside the trace view (#43).

### Fixed

- List items read from the cluster carry their `apiVersion` and `kind` (#45).
- The sidebar entry shows the Crossplane icon, which the earlier call did not pass to Headlamp
  (#41).
- Headlamp routes are prefixed with `/c/<cluster>`, and the trace page reads its parameters
  through `useParams()` (#35).

### Changed

- README screenshots refreshed from a live Headlamp v0.1.2 (#46).

## [0.1.1] - 2025

### Added

- A Headlamp Map source built from the same traces: one node per composite and composed resource,
  one edge per link (#17, #19).
- Design tokens, the `StatusBadge` component and an SVG topology diagram for the map overview
  (#33).
- The plugin bundles itself for Headlamp's plugin directory, and the README shows screenshots of
  the list, the trace page and the map (#22, #29).

### Fixed

- The composite resource list builds its rows from each composite's own conditions (#34).
- The bundle registers itself when Headlamp evaluates `main.js` as a browser script (#23).

## [0.1.0] - 2025

### Added

- The composite resource list at `/crossplane`, with failing, missing and not readable resources
  first (#13).
- The trace page for one composite resource: the deepest resource that is not ready, its reason,
  and the `Warning` events about each resource on the path (#16).
- `buildTrace`, the pure tree builder, and `rollup`, which gives each node one status (#5, #7).

[Unreleased]: https://github.com/Smana/headlamp-crossplane-trace/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Smana/headlamp-crossplane-trace/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/Smana/headlamp-crossplane-trace/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Smana/headlamp-crossplane-trace/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Smana/headlamp-crossplane-trace/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Smana/headlamp-crossplane-trace/releases/tag/v0.1.0
