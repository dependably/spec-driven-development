# Contributing to sdd

Thanks for your interest in improving `@dependably/sdd`.

## Requirements

- **Node.js ≥ 22** and **npm ≥ 10** (see `engines`).
- The package is ESM (`"type": "module"`) and written in **TypeScript**,
  compiled by `tsc` to `dist/`. The published `bin` is `dist/cli.js` — nothing
  ships from `src/`, so a change is not "done" until it builds.
- The only runtime dependency is `yaml`. Please keep it that way: a spec-format
  CLI that pulls in a dependency tree is a supply-chain liability for every repo
  it is installed into.

## Getting started

```bash
git clone https://github.com/dependably/sdd.git
cd sdd
npm install
npm run setup:hooks   # enable the pre-commit hook (lint + build, tests advisory)
```

## The gate (run before opening a PR)

```bash
npm run lint          # eslint (must be clean)
npm test              # node --test tests/*.test.js — `pretest` builds first
npm run build         # tsc -> dist/ (prebuild wipes dist/)
```

- All three must pass; `prepublishOnly` also runs `lint` + `test`.
- `npm test` runs `npm run build` via `pretest`, so a type error fails the test
  command too. Run `npm run build` on its own when you want the compiler output
  without the test noise.
- New behavior needs tests. For a bug fix, add a regression test that **fails
  before** your change and passes after — a fix that ships without one is a fix
  nobody can prove stayed fixed.
- Tests use the Node built-in runner (`node:test` + `node:assert`), not Jest.
  They live in `tests/*.test.js` and exercise the compiled output in `dist/`.

## Style & design

- ESLint (flat config, `typescript-eslint`) enforces style; keep functions within
  the project's complexity budget (refactor rather than nesting deeply).
- **`src/spec/format.ts` is the single source of truth for the spec format.** The
  rules are not duplicated in a template, a skill, or a doc — anything that needs
  to know the format asks the CLI. If you find a second copy of a rule, that is
  the bug.
- Match the surrounding code's idiom, comment density, and error typing.
- Update `CHANGELOG.md` (under `## [Unreleased]`) and the relevant docs
  (`README.md`, `METHODOLOGY.md`) when you change behavior.

## Pull requests

1. Branch off `main` (`fix/…`, `feat/…`, `chore/…`). `main` is protected — every
   change lands through a merge request, including a version bump.
2. Keep the change focused; include tests and a clear description.
3. Ensure lint + build + tests are green. CI runs the same gate plus a secret
   scan and a Node matrix (22, 24).

## Releases and registries

The package goes to two registries, and they are not interchangeable:

| Registry | What lands there | Published by |
|---|---|---|
| `dependably.northwardlabs.ca` | Our own instance, dogfooded — the release under `latest`, plus `<version>-dev.<pipeline-iid>.<sha>` builds under the `dev` dist-tag | GitLab CI (`publish`, `publish-dev`) |
| `npmjs.org` | The public release, with provenance | The GitHub mirror's workflow |

Releases are tag-driven: merge the version bump, then push `vX.Y.Z` on `main`.
Both publish jobs and the mirror job appear as manual gates on that tag's
pipeline, in that order — the internal registry is served before the public one.

Install an internal build deliberately:

```bash
npm install @dependably/sdd@dev --registry https://dependably.northwardlabs.ca/npm/
```

`latest` is never moved by a `dev` publish, so a plain install cannot pick one up.

### CI/CD variables

| Variable | Scope | Used for |
|---|---|---|
| `REGISTRY_URL` | unprotected | Instance base URL; the npm registry is `$REGISTRY_URL/npm/` |
| `REGISTRY_KEY` | unprotected, masked | Restoring dependencies, and — today — publishing too. Unprotected so MR pipelines can resolve through the private feed, which means **every merge request can read it** |
| `REGISTRY_PUBLISH_KEY` | **protected**, masked | Optional, and not currently set. If it exists, the publish jobs prefer it automatically; see the note below |
| `dependencyTrack_url` / `dependencyTrack_token` | protected | SBOM upload |
| `SONAR_HOST_URL` / `SONAR_TOKEN` | protected | SonarQube (default branch only). The job's rule requires `SONAR_TOKEN`, so an unset token means the scan silently does not run at all — no job appears in the pipeline. The project key is **not** a variable; it lives in `sonar-project.properties` |
| `GITHUB_MIRROR_TOKEN` / `GITHUB_MIRROR_REPO` | protected | Pushing to the public GitHub mirror |

### A known, accepted risk in the publish path

Publishing currently uses `REGISTRY_KEY`, the same token used to restore. That
token is exposed to unprotected refs — a merge-request pipeline's `npm ci`
resolves through the private feed, which only works because the variable is in
scope there. An MR pipeline runs code authored in the merge request, so **anyone
who can open a merge request can read the token and publish to the registry the
rest of the suite installs from**, and registry versions are immutable, so a bad
publish can only be superseded, never withdrawn.

This is accepted for now because the alternative is a token that does not exist.
To close it, create `REGISTRY_PUBLISH_KEY` as a **protected + masked** variable
scoped to publish; the publish jobs already prefer it when present, so no
pipeline change is needed. Protecting `v*` in **Protected Tags** is worth doing
regardless — it controls who can cut a release — but it only becomes a
credential boundary once that separate token exists.

## Reporting security issues

Please do **not** open a public issue for a vulnerability — see
[`SECURITY.md`](./SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the
project's [Apache-2.0](./LICENSE) license.
