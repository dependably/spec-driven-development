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
git clone https://github.com/dependably/spec-driven-development.git
cd spec-driven-development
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
   change lands through a pull request, including a version bump.
2. Keep the change focused; include tests and a clear description.
3. Ensure lint + build + tests are green. CI runs the same gate plus a secret
   scan and a Node matrix (22, 24).

## Releases

Releases are tag-driven: after the version-bump PR lands on `main`, a maintainer
pushes the matching `vX.Y.Z` tag. The [CI workflow](.github/workflows/ci.yml)
asserts the tag matches `package.json`, builds and packs **once**, creates the
GitHub Release with the tarball and a signed SLSA build provenance attestation,
and publishes the same bytes to npm with provenance. Verify what shipped:

```bash
gh attestation verify dependably-sdd-X.Y.Z.tgz -R dependably/spec-driven-development
```

```bash
npm audit signatures
```

## Reporting security issues

Please do **not** open a public issue for a vulnerability — see
[`SECURITY.md`](./SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the
project's [Apache-2.0](./LICENSE) license.
