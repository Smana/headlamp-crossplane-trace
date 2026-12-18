---
name: prepare-release-pull-request
description: "How to prepare a release pull request for a new version of this Headlamp plugin: bump every file that carries the version together, cut the CHANGELOG section, update the install URL, and leave the archive checksum to the release workflow. Use when a task bumps the plugin version, prepares or reviews a release, or touches CHANGELOG.md or artifacthub-pkg.yml."
metadata:
  maku-roles: "implementer"
---

# Prepare a release pull request

A release is two steps, done by two different actors. This skill is the first one.

1. A **release pull request** on `main`, written by a contributor: every version
   field, the changelog section and the install URL change together.
2. A `v<X.Y.Z>` **tag**, after which `.github/workflows/release.yaml` builds the
   tarball, publishes the GitHub release and records the archive checksum.
   Nobody writes that checksum by hand.

The version bump to 0.2.1 (#102) and its install-metadata follow-up (#107) are
the example to avoid: the version changed in three files, and the changelog
never got a `0.2.1` section. A release pull request that misses one of the
files below is incomplete, even when every check passes.

## 1. Choose the version

Follow Semantic Versioning, as `CHANGELOG.md` states in its header. Before
starting, read the `[Unreleased]` section of `CHANGELOG.md`: the entries under
`Added` and `Changed` tell whether the release is a minor or a patch one.

## 2. Bump the version in every file that carries it

Change all of them in the same pull request (L-1).

| File | What to change |
| --- | --- |
| `package.json` | `version`. The release workflow reads it and fails when the tag differs. |
| `package-lock.json` | Both `version` fields: the one at the top and the one under `packages[""]`. |
| `artifacthub-pkg.yml` | `version`, and the `vX.Y.Z` in the `headlamp/plugin/archive-url` annotation (the tarball name carries the same version). |
| `README.md` | The `vX.Y.Z` install URL: the release tarball link in the install instructions. |
| `CHANGELOG.md` | The release section, see step 3. |

Do not run `npm version`: it edits `package.json` and `package-lock.json` and
can create a commit and a tag, which is the maintainer's step. Edit the files
and let the pull request carry the change.

Check that nothing was missed:

```sh
grep -nE "0\.2\.1|v0\.2\.1" package.json package-lock.json artifacthub-pkg.yml README.md
```

Replace `0.2.1` with the previous version. The output lists every place that
still names the old version; each one is either a version field you forgot or a
historical mention, such as a changelog section or a screenshot caption, which
stays as it is.

## 3. Cut the changelog section (L-2)

In `CHANGELOG.md`:

1. Add a new `## [X.Y.Z] - YYYY-MM-DD` section below `[Unreleased]`, with
   today's date in the same form as the earlier sections.
2. Move every entry from `[Unreleased]` into it, under the same
   `### Added`, `### Changed` and `### Fixed` headings. Drop a heading that
   would be left empty.
3. Keep `[Unreleased]` above the new section, empty.
4. Check that each entry ends with its pull request number, for example
   `(#67)`. An entry without one is either unreleased work or a forgotten
   number: find the number before pushing.

Keep the format of Keep a Changelog that the file already follows.

## 4. Leave the archive checksum alone (L-3)

`artifacthub-pkg.yml` also carries a `headlamp/plugin/archive-checksum`
annotation. Never compute, guess or paste a value for it in the release pull
request. The checksum is the SHA-256 of the tarball the release workflow
builds, so it cannot be known before the tag exists.

After the `v<X.Y.Z>` tag is pushed, `.github/workflows/release.yaml` runs
`scripts/checksum.sh` with `--update`, then commits the new value to `main`
itself. The value that is in the file during the release pull request is the
checksum of the previous release, and that is correct: the pull request
changes `version` and `headlamp/plugin/archive-url` only.

To check a published tarball locally, run `scripts/checksum.sh` with
`--verify` after building it; a mismatch after a release means the workflow
did not commit, not that the pull request should.

## 5. Check and open the pull request

- The diff of the pull request touches only the files of step 2 and
  `CHANGELOG.md`, unless the task says otherwise.
- The release workflow's own check, run locally before pushing:

  ```sh
  test "v$(node -p "require('./package.json').version")" = "v<X.Y.Z>"
  ```

- The npm checks of `AGENTS.md` still pass; a release is merged only from a
  green `main`.
- Tagging is not part of the pull request. A maintainer pushes the `v<X.Y.Z>`
  tag after merging it, and the workflow does the rest.

## Checklist

- [ ] `package.json`, both `version` fields of `package-lock.json`, and
      `version` and `headlamp/plugin/archive-url` in `artifacthub-pkg.yml`
      carry the new version in this one pull request.
- [ ] `README.md` installs the new `vX.Y.Z` tarball.
- [ ] `CHANGELOG.md` has an empty `[Unreleased]` above a new
      `[X.Y.Z] - YYYY-MM-DD` section, and every entry ends with its pull
      request number.
- [ ] `headlamp/plugin/archive-checksum` in `artifacthub-pkg.yml` is unchanged.
- [ ] No tag was created.
