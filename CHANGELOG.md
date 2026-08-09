# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **`enforced_by:` frontmatter — the gates behind an invariant, named where a check can read them.** `CONVENTIONS` §4 has always insisted that every invariant state how it is enforced and that "a rule with no enforcement mechanism is an aspiration", but only in prose, which nothing can report on. Naming the tests and CI gates in frontmatter makes both failure directions mechanical: `sdd validate` warns when a standing spec states `## Invariants` and names no gate, and `sdd-housekeeping` gains check 10, which greps the source repo for each name and reports the ones that have vanished. The second direction is the one that rots silently — deleting a compliance test fails nothing, so a spec goes on asserting a rule is binding long after the thing that bound it was removed. Invalid on `kind: work-item`: a work item records one change, and the invariant belongs on the standing spec it amends.
- **A materiality threshold (`METHODOLOGY` §2.0), separating the mandatory obligation from the optional one.** Every work item previously faced the same full ceremony, and the observed equilibrium in the first adopting repo was zero work-item specs against a long stream of merged MRs — full ceremony or nothing, so teams pick nothing. The standing-spec amendment is now the unconditional part (an MR touching an active standing spec's `source_refs` amends it or records why not); the `SPEC-<iid>` work-item spec is required for features and for changes that decide something no spec covers, and is otherwise the author's call. This protects the artifact anyone actually retrieves a year later with the smaller of the two asks. `sdd-spec-advisor` mode 1 now makes that call explicitly before drafting.

### Fixed
- **`METHODOLOGY` §7's drift taxonomy had itself drifted** — it listed seven checks against `sdd-housekeeping`'s nine, and still defined source drift against *the spec file's own last commit*, the self-disarming baseline that `reviewed_at` was introduced to replace. Anyone implementing from the methodology rather than the skill would have rebuilt the bug. §7 now matches the skill, states why the baseline is what it is, and notes that every check in it runs spec → code — with the code → spec direction (taxonomy terms with no spec at all) called out as living in `sdd validate` instead.

## [0.1.0] - 2026-08-07

### Added
- **Spec-driven development now ships as an installable CLI, `@dependably/sdd`.** It was previously a Claude Code plugin: a directory of skills you cloned and pointed `core.hooksPath`-style config at, which meant the methodology could only be adopted by Claude Code users, could not be versioned against the repos that consumed it, and had no way to be pinned. Packaging it as an npm CLI (`sdd`, ESM, Node ≥ 22) makes it a normal dependency — installable, semver'd, and usable by any agent or by a human at a terminal. The skills remain, but they are now something the CLI generates and keeps current rather than the delivery mechanism itself.
- **The spec format has one implementation, in TypeScript, and it is the CLI.** The rules previously lived in Python helper scripts that the skills shelled out to, while the same rules were restated in prose inside the skill files and again in the templates — three copies that drifted independently, so a spec could pass the validator and still be rejected by the instructions an agent was reading. `src/spec/format.ts` is now the single source of truth: `sdd parse` and `sdd validate` are thin commands over it, and anything else that needs to know what a valid spec looks like asks the CLI instead of carrying its own copy. Dropping Python also drops the requirement that every consumer of the methodology have a Python toolchain alongside Node.

### Security
- **Release pipeline:** every `v*` tag is gated on a full-history TruffleHog scan, lint, and the test matrix, and produces a signed SLSA Build L2 provenance attestation over the exact packed tarball plus a signed production-only CycloneDX SBOM, both attached to the GitHub Release. `npm publish --provenance` records the same lineage on npmjs.org.

### Known issues
- **`overrides` pins `tinyglobby` to `0.2.15`.** The local registry returns empty `dependencies` metadata for `tinyglobby@0.2.17`, so npm resolves it as a leaf and installs neither `fdir` nor `picomatch`; eslint then dies at require time with an unresolvable import, taking `npm run lint` (and therefore the pre-commit hook and CI's lint job) down with it. The pin is a workaround for bad registry metadata, not for anything wrong with `0.2.17` itself — remove it once the upstream metadata is correct.
