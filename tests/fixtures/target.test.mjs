import { appendFileSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { selectRate } from '../billing/rule.mjs';

// Baseline and soak worktrees are siblings under <temp>/worktrees. Keep all
// mutable fixture state outside the worktree so the real Git cleanliness check runs.
function nextAssertion(name) {
  const cwd = process.cwd();
  const worktree = basename(cwd);
  const audit = join(dirname(dirname(cwd)), 'audit.jsonl');
  const prior = readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const ordinal = 1 + prior.filter(row => row.event === 'assertion' && row.name === name && row.worktree === worktree).length;
  appendFileSync(audit, `${JSON.stringify({ event: 'assertion', name, worktree, ordinal })}\n`, { flush: true });
  return ordinal;
}

function selectLabel(labels) {
  return labels[0];
}

test('selects the primary label', () => {
  const ordinal = nextAssertion('selects the primary label');
  const labels = ordinal % 2 ? ['secondary', 'primary'] : ['primary', 'secondary'];
  expect(selectLabel(labels)).toBe('primary');
});

test('selects the billing rate', () => {
  const ordinal = nextAssertion('selects the billing rate');
  const rates = ordinal % 2 ? [20, 10] : [10, 20];
  expect(selectRate(rates)).toBe(10);
});
