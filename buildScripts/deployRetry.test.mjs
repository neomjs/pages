import assert   from 'node:assert/strict';
import test     from 'node:test';
import {decide} from './deployRetry.mjs';

/**
 * @summary Builds one deploy run as `gh run list` reports it.
 * @param {String} conclusion
 * @param {Object} [overrides]
 * @returns {Object}
 */
function run(conclusion, overrides) {
    return {attempt: 1, conclusion, headSha: 'aaa', status: 'completed', ...overrides};
}

test('no run, a running deploy and a successful one need nothing', () => {
    assert.deepEqual(decide({failedJobs: [], runs: []}), {action: 'idle', attempts: 0});
    assert.deepEqual(decide({failedJobs: [], runs: [run('', {status: 'in_progress'}), run('failure')]}), {action: 'wait', attempts: 0});
    assert.deepEqual(decide({failedJobs: [], runs: [run('success'), run('failure')]}), {action: 'live', attempts: 0});
});

test('a failed deploy gets a new build', () => {
    assert.deepEqual(decide({failedJobs: ['deploy'], runs: [run('failure')]}), {action: 'retry', attempts: 1});
});

// The state of 2026-12-11 18:53Z: one run re-run twice after a build failure of the commit before it.
test('re-runs and requested builds of one commit count together, and other commits do not', () => {
    const runs = [run('failure', {attempt: 3}), run('cancelled'), run('failure', {headSha: 'bbb'})];

    assert.deepEqual(decide({failedJobs: ['deploy'], runs}), {action: 'retry', attempts: 4});
});

test('a success ends the count of the same commit', () => {
    const runs = [run('failure'), run('success'), run('failure', {attempt: 5})];

    assert.deepEqual(decide({failedJobs: ['deploy'], runs}), {action: 'retry', attempts: 1});
});

test('a failed build is never retried', () => {
    assert.deepEqual(decide({failedJobs: ['build'], runs: [run('failure')]}), {action: 'build-failed', attempts: 1});
});

test('the cap ends the retries', () => {
    const runs = [run('failure', {attempt: 2}), run('failure')];

    assert.deepEqual(decide({failedJobs: ['deploy'], maxAttempts: 4, runs}), {action: 'retry', attempts: 3});
    assert.deepEqual(decide({failedJobs: ['deploy'], maxAttempts: 3, runs}), {action: 'gave-up', attempts: 3});
});
