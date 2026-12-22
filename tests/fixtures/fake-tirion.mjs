import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// This child stands in for the Tirion CLI. The job's real prompt selects which
// edit to make; it never commits, publishes, or returns a manufactured test result.
const [, , flag, prompt] = process.argv;
assert.equal(flag, '--prompt');
const evidence = JSON.parse(prompt.split('\n').find(line => line.startsWith('{')));
assert.equal(evidence.file, 'tests/target.test.mjs');
assert.equal(evidence.flakeRate, '1/2 (50.00%)');
assert.ok(evidence.stacks.length > 0);

const patches = {
  'selects the primary label': [
    'tests/target.test.mjs',
    'return labels[0];',
    "return labels.find(label => label === 'primary');",
  ],
  'selects the billing rate': [
    'billing/rule.mjs',
    'return rates[0];',
    'return rates.find(rate => rate === 10);',
  ],
};
assert.ok(Object.hasOwn(patches, evidence.test), `Unexpected repair request: ${evidence.test}`);
const [file, before, after] = patches[evidence.test];
const edit = join(process.cwd(), file);
const source = readFileSync(edit, 'utf8');
assert.equal(source.split(before).length, 2, 'Expected exactly one unstable selection to repair');
writeFileSync(edit, source.replace(before, after), { flush: true });
appendFileSync(process.env.PULL_PLUG_AUDIT, `${JSON.stringify({ event: 'edit', name: evidence.test, file })}\n`, { flush: true });
