// The CLAUDE.md block — the only place sdd writes into a file it does not own.
// Every case here is a way a careless implementation eats someone's hand-written
// instructions: reformatting outside the markers, duplicating on re-run, leaving
// residue after removal, or "repairing" markers it should have refused.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BEGIN_MARKER,
  END_MARKER,
  ClaudeMdError,
  applyBlock,
  blockIsCurrent,
  findBlock,
  removeBlock,
  renderBlock
} from '../dist/claudemd.js';

const CONFIG = {
  rag: { endpoint: 'http://localhost:8080/mcp', mcp_server: 'spec-rag', poll_interval_seconds: 3600 },
  scm: { type: 'gitlab', project: 'group/project' },
  spec_repo: { url: 'https://forge.example.com/group/project.spec.git' }
};
const BLOCK = renderBlock(CONFIG, '1.2.3');

test('the block names the spec repo, the config file and both rules', () => {
  assert.match(BLOCK, /group\/project\.spec\.git/);
  assert.match(BLOCK, /sdd\.config\.yml/);
  assert.match(BLOCK, /spec review before opening an MR/i);
  assert.match(BLOCK, /source_refs/);
});

test('applying twice is byte-identical', () => {
  const once = applyBlock('# Project\n\nHand-written notes.\n', BLOCK);
  assert.equal(applyBlock(once, BLOCK), once);
  assert.ok(blockIsCurrent(once, BLOCK));
});

test('appending leaves exactly one blank line and no trailing edit', () => {
  const prior = '# Project\n\nHand-written notes.\n';
  const after = applyBlock(prior, BLOCK);
  assert.ok(after.startsWith(prior), 'prior bytes must be a prefix');
  assert.equal(after.slice(prior.length), `\n${BLOCK}`);
});

test('replacing touches nothing before or after the markers', () => {
  const before = '# Project\n\nBefore text.\n\n';
  const after = '\n## After\n\nText that must survive, not reformatted.\n';
  const stale = `${BEGIN_MARKER}\nstale content\n${END_MARKER}\n`;
  const result = applyBlock(before + stale + after, BLOCK);
  assert.equal(result, before + BLOCK + after);
});

test('removal restores the exact prior bytes, separator included', () => {
  const prior = '# Project\n\nHand-written notes.\n';
  assert.equal(removeBlock(applyBlock(prior, BLOCK)), prior);
});

test('removal of a mid-file block keeps the text after it', () => {
  const text = `A\n\n${BLOCK}\n## B\n`;
  assert.equal(removeBlock(text), 'A\n\n## B\n');
});

test('a file with no block is returned untouched', () => {
  assert.equal(removeBlock('# Project\n'), '# Project\n');
  assert.equal(findBlock('# Project\n'), null);
});

test('an unclosed begin marker is refused, not guessed', () => {
  assert.throws(() => applyBlock(`# P\n\n${BEGIN_MARKER}\nstuff\n`, BLOCK), (e) => {
    assert.ok(e instanceof ClaudeMdError);
    assert.match(e.message, /never closed/);
    return true;
  });
});

test('an end marker with no begin is refused', () => {
  assert.throws(
    () => applyBlock(`# P\n\n${END_MARKER}\n`, BLOCK),
    (e) => e instanceof ClaudeMdError && /with no/.test(e.message)
  );
});

test('an end marker before the begin marker is refused', () => {
  assert.throws(
    () => applyBlock(`${END_MARKER}\nx\n${BEGIN_MARKER}\n`, BLOCK),
    (e) => e instanceof ClaudeMdError && /before/.test(e.message)
  );
});

test('nested or duplicated markers are refused', () => {
  const nested = `${BEGIN_MARKER}\n${BEGIN_MARKER}\nx\n${END_MARKER}\n${END_MARKER}\n`;
  assert.throws(
    () => applyBlock(nested, BLOCK),
    (e) => e instanceof ClaudeMdError && /nested or duplicated/.test(e.message)
  );
});

test('a marker quoted inside prose is not treated as a delimiter', () => {
  // Someone documenting the markers in their own CLAUDE.md must not have that
  // sentence silently turned into the block boundary.
  const text = `We delimit with ${BEGIN_MARKER} and ${END_MARKER} markers.\n`;
  assert.throws(
    () => applyBlock(text, BLOCK),
    (e) => e instanceof ClaudeMdError && /alone on its line/.test(e.message)
  );
});

test('a file without a trailing newline still gets a line-start block', () => {
  const after = applyBlock('# P\nno trailing newline', BLOCK);
  assert.equal(after, `# P\nno trailing newline\n\n${BLOCK}`);
});
