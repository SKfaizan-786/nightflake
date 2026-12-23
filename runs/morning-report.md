# NightFlake Morning Report

Shift **2026-12-22** · Complete · Base: 0409b524f9e4af725725014c59d0f1d1f63610d2

- **Total runs:** 110
- **Hunter runs:** 80
- **Soak runs (all attempts):** 30
- **Duration:** 10h 57m 56s
- **Started at:** 2026-12-22T15:51:49.237Z
- **Completed at:** 2026-12-23T02:49:45.661Z

Run totals include all recorded trials, including unsuccessful attempts. An interrupted, uncheckpointed run is not counted.

## Fixed pull requests

### WebhookClient reports delivery by the next dispatch tick — tests/webhookClient.test.ts

- Pull request: [#2](https://github.com/SKfaizan-786/nightflake-target/pull/2)
- Before flake rate: 14/80 (17.50%)
- After soak — Attempt 1: 30/30 passed; 30 recorded.
- Sonar gate: PASSED — Sonar quality gate passed for analysis b1f0b2c9-051c-4ede-ae39-89ab23f0a0d6. (analysis b1f0b2c9-051c-4ede-ae39-89ab23f0a0d6)

## Needs human

### TtlCache keeps inventory cached while a follow-up request is scheduled — tests/ttlCache.test.ts

- Hunter flake rate: 13/80 (16.25%)
- Reason: Anti-cheat guard refused the patch: Tirion did not produce a new patch

**Original hunter stacks**

```text
AssertionError: expected undefined to be 12 // Object.is equality
    at C:/Users/faizan/Documents/nightflake/state/2026-12-22/worktrees/baseline/tests/ttlCache.test.ts:52:33
    at async file:///C:/Users/faizan/Documents/nightflake-target/node_modules/@vitest/runner/dist/chunk-artifact.js:1903:20
```

### Ledger accepts only one concurrent debit when funds cover only one — tests/ledgerLock.test.ts

- Hunter flake rate: 80/80 (100.00%)
- Reason: Automatic repair refused: deterministic failure. Production and billing fixes are outside the automated repair scope.

**Original hunter stacks**

```text
AssertionError: expected [ true, true ] to have a length of 1 but got 2
    at Proxy.<anonymous> (file:///C:/Users/faizan/Documents/nightflake-target/node_modules/@vitest/expect/dist/index.js:1389:20)
    at Proxy.<anonymous> (file:///C:/Users/faizan/Documents/nightflake-target/node_modules/@vitest/expect/dist/index.js:1156:15)
    at Proxy.methodWrapper (file:///C:/Users/faizan/Documents/nightflake-target/node_modules/chai/index.js:1737:25)
    at C:/Users/faizan/Documents/nightflake/state/2026-12-22/worktrees/baseline/tests/ledgerLock.test.ts:52:37
    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    at async file:///C:/Users/faizan/Documents/nightflake-target/node_modules/@vitest/runner/dist/chunk-artifact.js:1903:20
```

## Hunter classifications

- JobQueue starts the default order queue empty — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- JobQueue publishes a notification through the shared queue — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- JobQueue claims pending jobs in insertion order — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- JobQueue rejects duplicate pending and in-flight IDs — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- JobQueue releases an ID once its claimed job is acknowledged — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- JobQueue retries a claimed job at the back of the queue — tests/jobQueue.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger debits an account in integer cents — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger allows a debit equal to the balance — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger does not overdraw on a single debit — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger treats unknown accounts as having no funds — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger rejects non-positive or non-integer amounts — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger handles concurrent debits against different accounts independently — tests/ledgerLock.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- Ledger accepts only one concurrent debit when funds cover only one — tests/ledgerLock.test.ts: DETERMINISTIC\_FAIL · 0 passed, 80 failed · 80/80 (100.00%)
- TtlCache misses an unknown SKU — tests/ttlCache.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- TtlCache returns a cached zero quantity — tests/ttlCache.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- TtlCache expires an entry at its deadline — tests/ttlCache.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- TtlCache refreshes both the value and deadline when overwritten — tests/ttlCache.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- TtlCache rejects invalid TTLs and supports explicit invalidation — tests/ttlCache.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- TtlCache keeps inventory cached while a follow-up request is scheduled — tests/ttlCache.test.ts: FLAKY · 67 passed, 13 failed · 13/80 (16.25%)
- WebhookClient posts the order as JSON with a stable idempotency key — tests/webhookClient.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- WebhookClient reports unsuccessful HTTP responses to the caller — tests/webhookClient.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- WebhookClient preserves a transport rejection — tests/webhookClient.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- WebhookClient aborts delivery when the transport exceeds its deadline — tests/webhookClient.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- WebhookClient requeues a failed delivery and syncs a reserved order once over HTTP — tests/webhookClient.test.ts: STABLE · 80 passed, 0 failed · 0/80 (0.00%)
- WebhookClient reports delivery by the next dispatch tick — tests/webhookClient.test.ts: FLAKY · 66 passed, 14 failed · 14/80 (17.50%)

## Crash and recovery

### Recovery 1

- **Crash at:** 2026-12-22T22:33:28.043Z
- **Last checkpoint at:** 2026-12-22T22:33:27.548Z
- **Resumed at:** 2026-12-22T22:34:32.378Z
- **Detail:** Worker exited with code 1; resuming from last durable checkpoint

### Recovery 2

- **Crash at:** 2026-12-22T22:34:32.781Z
- **Last checkpoint at:** 2026-12-22T22:34:32.378Z
- **Resumed at:** 2026-12-23T02:45:14.822Z
- **Detail:** Worker exited with code 1; resuming from last durable checkpoint
