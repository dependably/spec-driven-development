#!/usr/bin/env node
/**
 * @dependably/sdd — spec-driven development on RAG.
 *
 * Thin argument parsing only; every command lives in src/commands/.
 */

import { doctor } from './commands/doctor.js';
import { format } from './commands/format.js';
import { init } from './commands/init.js';
import { parse } from './commands/parse.js';
import { update } from './commands/update.js';
import { validate } from './commands/validate.js';
import { packageVersion } from './paths.js';

const USAGE = `sdd — spec-driven development on RAG

Usage:
  sdd init     [repo] [options]             configure a source repo
  sdd doctor   [repo] [--json]              prove the chain works, link by link
  sdd update   [repo] [--check]             regenerate agent files after an upgrade
  sdd validate [repo] [--json] [--strict]   check a spec repo's format
               [--refs [--source <dir>]]    ...and that its refs still resolve in code
  sdd format   [repo] [--check] [--json]    write the generated \`## Relationships\` blocks
  sdd parse    [repo] --json                emit the parsed corpus (used by ingest)

init options:
  --rag-endpoint <url>        query API endpoint          (default http://localhost:8080/mcp)
  --rag-token <token>         bearer token for it   (developer config, never committed)
  --mcp-server <name>         MCP server registered against it   (default spec-rag)
  --scm-type <gitlab|github>  SCM type                  (detected from the git remote)
  --scm-project <path>        this repo's path on the SCM      (detected)
  --spec-repo <url>           git URL of the spec repo            (project config)
  --spec-repo-url <url>       your clone URL for it, e.g. ssh      (developer config)
  --poll-interval <seconds>   re-index interval, mirrors the deployment (default 3600)
  --spec-repo-scaffold <dir>  create a new spec repo from the template, then stop
  --no-claude-md              leave CLAUDE.md alone
  --remove                    strip the CLAUDE.md block and its separator
  --force                     rewrite an existing .sddconfig
  --yes                       take detected defaults without prompting

Options:
  --check     verify only; write nothing, exit non-zero on drift
  --fix       write (the default for \`sdd format\`); the opposite of --check
  --json      machine-readable output
  --strict    treat warnings as failures (what CI uses)
  -h, --help  show this help
  -V          show version
`;

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

type FlagRead = { name: string; value: string | true; consumed: number };

/** One flag, with the argument after it when it takes a separate value. */
function readFlag(
  arg: string,
  next: string | undefined,
  boolFlags: Set<string>,
  valueFlags: Set<string>
): FlagRead | string {
  const eq = arg.indexOf('=');
  const name = eq === -1 ? arg : arg.slice(0, eq);
  if (boolFlags.has(name)) {
    return eq === -1 ? { name, value: true, consumed: 1 } : `${name} takes no value`;
  }
  if (!valueFlags.has(name)) return `unknown option '${name}'`;
  if (eq !== -1) return { name, value: arg.slice(eq + 1), consumed: 1 };
  if (next === undefined) return `${name} needs a value`;
  return { name, value: next, consumed: 2 };
}

/** Unknown flags are refused rather than ignored: a misspelt `--spec-repo` that
 *  is silently dropped writes a config full of defaults and says it worked. */
function parseArgs(args: string[], boolFlags: Set<string>, valueFlags: Set<string>): Parsed | string {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg.startsWith('-')) {
      const read = readFlag(arg, args[i + 1], boolFlags, valueFlags);
      if (typeof read === 'string') return read;
      flags.set(read.name, read.value);
      i += read.consumed;
    } else {
      positional.push(arg);
      i++;
    }
  }
  return { positional, flags };
}

function str(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

async function runInit(rest: string[]): Promise<number> {
  const parsed = parseArgs(
    rest,
    new Set(['--no-claude-md', '--check', '--force', '--remove', '--yes']),
    new Set([
      '--rag-endpoint',
      '--rag-token',
      '--mcp-server',
      '--scm-type',
      '--scm-project',
      '--spec-repo',
      '--spec-repo-url',
      '--poll-interval',
      '--spec-repo-scaffold'
    ])
  );
  if (typeof parsed === 'string') return usageError(parsed);
  const { flags } = parsed;
  return init({
    repo: parsed.positional[0] ?? '.',
    ragEndpoint: str(flags, '--rag-endpoint'),
    ragToken: str(flags, '--rag-token'),
    mcpServer: str(flags, '--mcp-server'),
    scmType: str(flags, '--scm-type'),
    scmProject: str(flags, '--scm-project'),
    specRepo: str(flags, '--spec-repo'),
    specRepoUrl: str(flags, '--spec-repo-url'),
    pollInterval: str(flags, '--poll-interval'),
    scaffold: str(flags, '--spec-repo-scaffold'),
    claudeMd: !flags.has('--no-claude-md'),
    check: flags.has('--check'),
    force: flags.has('--force'),
    remove: flags.has('--remove'),
    yes: flags.has('--yes')
  });
}

async function runDoctor(rest: string[]): Promise<number> {
  const parsed = parseArgs(rest, new Set(['--json']), new Set());
  if (typeof parsed === 'string') return usageError(parsed);
  return doctor({ repo: parsed.positional[0] ?? '.', json: parsed.flags.has('--json') });
}

async function runUpdate(rest: string[]): Promise<number> {
  const parsed = parseArgs(rest, new Set(['--check', '--no-claude-md']), new Set());
  if (typeof parsed === 'string') return usageError(parsed);
  return update({
    repo: parsed.positional[0] ?? '.',
    check: parsed.flags.has('--check'),
    claudeMd: !parsed.flags.has('--no-claude-md')
  });
}

async function runValidate(rest: string[]): Promise<number> {
  const parsed = parseArgs(rest, new Set(['--json', '--strict', '--refs']), new Set(['--source']));
  if (typeof parsed === 'string') return usageError(parsed);
  const source = str(parsed.flags, '--source');
  // --source without --refs would look like it did something and check
  // nothing, which is the failure mode this whole command exists to avoid.
  if (source !== undefined && !parsed.flags.has('--refs')) {
    return usageError('--source only means something with --refs');
  }
  return validate({
    repo: parsed.positional[0] ?? '.',
    json: parsed.flags.has('--json'),
    strict: parsed.flags.has('--strict'),
    refs: parsed.flags.has('--refs'),
    ...(source !== undefined ? { source } : {})
  });
}

async function runFormat(rest: string[]): Promise<number> {
  const parsed = parseArgs(rest, new Set(['--check', '--fix', '--json']), new Set());
  if (typeof parsed === 'string') return usageError(parsed);
  // `--fix` is the default and exists only so a script can say what it
  // means; asking for both at once is a contradiction, not a preference.
  if (parsed.flags.has('--check') && parsed.flags.has('--fix')) {
    return usageError('--check and --fix are opposites; pass one or neither');
  }
  return format({
    repo: parsed.positional[0] ?? '.',
    check: parsed.flags.has('--check'),
    json: parsed.flags.has('--json')
  });
}

async function runParse(rest: string[]): Promise<number> {
  const parsed = parseArgs(rest, new Set(['--json']), new Set());
  if (typeof parsed === 'string') return usageError(parsed);
  return parse(parsed.positional[0] ?? '.');
}

async function main(argv: string[]): Promise<number> {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  if (args[0] === '-V' || args[0] === '--version') {
    console.log(packageVersion());
    return 0;
  }

  const command = args[0];
  const rest = args.slice(1);

  switch (command) {
    case 'init':
      return runInit(rest);
    case 'doctor':
      return runDoctor(rest);
    case 'update':
      return runUpdate(rest);
    case 'validate':
      return runValidate(rest);
    case 'format':
      return runFormat(rest);
    case 'parse':
      return runParse(rest);
    default:
      console.error(`sdd: unknown command '${command}'\n`);
      console.error(USAGE);
      return 2;
  }
}

function usageError(message: string): number {
  console.error(`sdd: ${message}\n`);
  console.error(USAGE);
  return 2;
}

process.exitCode = await main(process.argv);
