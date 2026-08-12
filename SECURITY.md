# Security Policy

## Supported versions

The latest published `@dependably/sdd` release on npm receives security fixes.
Older minor versions are not maintained — please upgrade to the latest `0.x`
before reporting.

| Version | Supported |
| ------- | --------- |
| latest `0.x` | Yes |
| < latest | No |

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue for an
unfixed vulnerability.

- Preferred: open a [GitHub private security advisory](https://github.com/dependably/spec-driven-development/security/advisories/new).
- Or email **michael@dependably.ca** with `[security] sdd` in the subject.

Please include a description, affected version, and a minimal reproduction (a
spec file, a `sdd.config.yml`, or the command line is ideal). We aim to
acknowledge within a few business days and to ship a fix or mitigation for
confirmed issues promptly.

## Scope & threat model

`sdd` is a local developer CLI. It reads **untrusted** spec repositories —
Markdown and YAML front-matter authored by whoever can push to the spec repo —
and it **writes** configuration and agent-instruction files into the repo you
point it at. Relevant hardening, and the kind of report we care about:

- **Spec parsing is untrusted input.** Front-matter and Markdown are parsed with
  the `yaml` package's default (core-schema) parser, which constructs no host
  objects and executes nothing.
  Reports of a crash, a hang, resource exhaustion (memory/CPU/ReDoS), or any
  parser-reachable code execution from a crafted spec file are in scope.
- **File writes are scoped to the target repo.** `sdd` scaffolds and updates
  files beneath the directory it is invoked in. A path in a spec, a config value,
  or a template that escapes that root — `../`, an absolute path, a symlink
  traversal — and causes a write outside it is a high-priority report.
- **No install, no code execution, no network.** `sdd` does not run package
  manager installs, does not shell out, and does not execute code from the spec
  repo; the CLI makes no network calls of its own (retrieval happens in the RAG
  MCP server, not here). A path that turns spec content into an executed command
  is a high-priority report.
- **It holds no credentials.** There is no token in `sdd.config.yml` and none on
  disk that `sdd` manages. The RAG service's bearer token lives in the **MCP
  server registration** (your MCP client's config), and forge credentials belong
  to the **forge MCP server** — `sdd` never reads, stores, or forwards either. A
  path where `sdd` logs, embeds in a generated file, or otherwise exfiltrates a
  secret from its environment is in scope.
- **Generated agent instructions are content, not authority.** `sdd` writes
  skill/instruction files that an agent will later read. Text in an untrusted
  spec that `sdd` copies verbatim into a generated instruction file, in a way
  that lets the spec author direct the reading agent, is in scope — report it.

Commands that write announce what they write; nothing outside the target repo
and its `.sdd/` working directory is touched.
