import assert         from 'node:assert/strict';
import test           from 'node:test';
import {decide, main} from './deployRetry.mjs';

/**
 * @summary Builds one deploy run of commit `aaa` as `gh run list` reports it, with the job conclusions of `gh run view`.
 * @param {String} conclusion The run's conclusion, and by default its `deploy` job's after a successful `build`
 * @param {Object} [overrides]
 * @returns {Object}
 */
function deployRun(conclusion, overrides) {
    return {conclusion, headSha: 'aaa', jobs: {build: 'success', deploy: conclusion}, status: 'completed', ...overrides};
}

/**
 * @summary Runs `decide` for the source head `aaa`, reading each run's jobs from the run itself.
 * @param {Object[]} runs
 * @param {Number}   [maxAttempts]
 * @returns {{action: String, attempts: Number}}
 */
function decideFor(runs, maxAttempts) {
    return decide({head: 'aaa', jobsOf: run => run.jobs, maxAttempts, runs});
}

/**
 * @summary A `gh` stand-in for `main`: answers from the given source head and runs, and records every call.
 * @param {String}   head
 * @param {Object[]} runs Deploy runs with a `databaseId` and their `jobs`
 * @returns {Function}
 */
function fakeGh(head, runs) {
    const gh = args => {
        const line = args.join(' ');

        gh.calls.push(line);

        if (line === 'api repos/neomjs/pages/pages --jq .source.branch') {
            return 'main\n';
        }

        if (line === 'api repos/neomjs/pages/commits/main --jq .sha') {
            return `${head}\n`;
        }

        if (line.startsWith('run list ') && args.includes('--commit')) {
            const sha = args[args.indexOf('--commit') + 1];

            return JSON.stringify(runs.filter(run => run.headSha === sha).map(({jobs, ...run}) => run));
        }

        if (line.startsWith('run list ') && args.includes('--branch')) {
            return JSON.stringify(runs.slice(0, 1).map(({jobs, ...run}) => run));
        }

        if (line.startsWith('run view ')) {
            return JSON.stringify(Object.entries(runs.find(run => line.startsWith(`run view ${run.databaseId} `)).jobs));
        }

        if (line === 'api --method POST repos/neomjs/pages/pages/builds --silent') {
            return '';
        }

        throw new Error(`Unexpected gh call: ${line}`);
    };

    gh.calls = [];

    return gh;
}

test('no run, a running deploy and a successful one need nothing', () => {
    assert.deepEqual(decideFor([]), {action: 'idle', attempts: 0});
    assert.deepEqual(decideFor([deployRun('', {status: 'in_progress'}), deployRun('failure')]), {action: 'wait', attempts: 0});
    assert.deepEqual(decideFor([deployRun('success'), deployRun('failure')]), {action: 'live', attempts: 0});
});

test('a failed deploy after a successful build gets a new build', () => {
    assert.deepEqual(decideFor([deployRun('failure')]), {action: 'retry', attempts: 1});
});

test('a failed or timed-out build is never retried', () => {
    for (const build of ['failure', 'timed_out']) {
        assert.deepEqual(decideFor([deployRun('failure', {jobs: {build, deploy: 'skipped'}})]), {action: 'build-failed', attempts: 0});
    }
});

test('a run that ended without a failed deploy gets no build', () => {
    assert.deepEqual(decideFor([deployRun('cancelled'), deployRun('failure')]), {action: 'other', attempts: 0});
    assert.deepEqual(decideFor([deployRun('failure', {jobs: {}})]), {action: 'other', attempts: 0});
});

test('a run of an older commit than the source head gets no build', () => {
    assert.deepEqual(decideFor([deployRun('failure', {headSha: 'old'})]), {action: 'stale', attempts: 0});
});

test('only failed deploys of the head count, back to a success or another commit', () => {
    const runs = [deployRun('failure'), deployRun('cancelled'), deployRun('failure'), deployRun('success'), deployRun('failure')];

    assert.deepEqual(decideFor(runs), {action: 'retry', attempts: 2});
    assert.deepEqual(decideFor([deployRun('failure'), deployRun('failure', {headSha: 'old'})]), {action: 'retry', attempts: 1});
});

test('cancelled runs do not use up the cap', () => {
    const runs = [deployRun('failure'), ...Array.from({length: 23}, () => deployRun('cancelled'))];

    assert.deepEqual(decideFor(runs, 24), {action: 'retry', attempts: 1});
});

test('the cap ends the retries', () => {
    const runs = [deployRun('failure'), deployRun('failure'), deployRun('failure')];

    assert.deepEqual(decideFor(runs, 4), {action: 'retry',   attempts: 3});
    assert.deepEqual(decideFor(runs, 3), {action: 'gave-up', attempts: 3});
});

test('the command asks for a build when the failed deploy is of the source head', () => {
    const gh = fakeGh('aaa', [deployRun('failure', {databaseId: 1})]);

    assert.equal(main({argv: [], env: {}, gh, log: () => {}}), 0);
    assert.equal(gh.calls.filter(call => call.includes('/pages/builds')).length, 1);
});

test('the command counts every deploy run of the head, so cancelled runs cannot hide a failed deploy from the cap', () => {
    const
        failed = Array.from({length: 24}, (_, index) => deployRun('failure', {databaseId: 100 + index})),
        runs   = [failed[0], deployRun('cancelled', {databaseId: 1}), deployRun('cancelled', {databaseId: 2}), ...failed.slice(1)],
        gh     = fakeGh('aaa', runs),
        lines  = [];

    assert.equal(main({argv: [], env: {}, gh, log: line => lines.push(line)}), 1);
    assert.equal(gh.calls.filter(call => call.includes('/pages/builds')).length, 0);
    assert.match(lines[0], /^::error::24 deploys of aaa failed\./)
});

test('the command asks for nothing when the source branch moved past the failed run', () => {
    const
        gh    = fakeGh('bbb', [deployRun('failure', {databaseId: 1})]),
        lines = [];

    assert.equal(main({argv: [], env: {}, gh, log: line => lines.push(line)}), 0);
    assert.equal(gh.calls.filter(call => call.includes('/pages/builds')).length, 0);
    assert.deepEqual(lines, ['The newest deploy run is of aaa, and main is at bbb, so no build is requested.']);
});
