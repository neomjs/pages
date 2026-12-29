import assert                               from 'node:assert/strict';
import {spawnSync}                          from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                             from 'node:os';
import {join}                               from 'node:path';
import test                                 from 'node:test';
import {decide, main}                       from './deployRetry.mjs';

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
 * @summary A `gh` stand-in for `main`: answers from the source branch's head and its runs. Any other call, a build request
 * included, throws, and so does the start of a workflow while GitHub builds the site from the branch.
 * @param {Function} readHead          Returns the source branch's head commit
 * @param {Object[]} runs              Deploy runs, newest first, with their `jobs`
 * @param {Object}   [options]
 * @param {String[]} [options.started] Takes the head commit at each start of `deploy.yml`
 * @param {String}   [options.type]    The `build_type` of the Pages source
 * @returns {Function}
 */
function fakeGh(readHead, runs, {started, type = 'legacy'} = {}) {
    const
        listed   = runs.map((run, index) => ({databaseId: index + 1, ...run})),
        workflow = type === 'legacy' ? 'pages-build-deployment' : 'deploy.yml';

    return args => {
        const line = args.join(' ');

        if (line === 'api repos/neomjs/pages/pages --jq {branch: .source.branch, type: .build_type}') {
            return JSON.stringify({branch: 'main', type});
        }

        if (line === 'api repos/neomjs/pages/commits/main --jq .sha') {
            return `${readHead()}\n`;
        }

        if (line === 'workflow run deploy.yml --repo neomjs/pages --ref main' && type === 'workflow') {
            started.push(readHead());
            return '';
        }

        if (line.startsWith(`run list --repo neomjs/pages --workflow ${workflow} --branch main `)) {
            return JSON.stringify(listed.slice(0, Number(args[args.indexOf('--limit') + 1])).map(({jobs, ...run}) => run));
        }

        if (line.startsWith('run view ')) {
            return JSON.stringify(Object.entries(listed.find(run => line.startsWith(`run view ${run.databaseId} `)).jobs));
        }

        throw new Error(`Unexpected gh call: ${line}`);
    };
}

/**
 * @summary Runs `callback` against a bare repository with one commit on `main` and two clones of it: the job's checkout,
 * shallow like the workflow's, and a person's.
 * @param {Function} callback Receives `{head, job, origin, person}`: the commit, and a `git` runner per repository
 */
function withRepository(callback) {
    const
        root   = mkdtempSync(join(tmpdir(), 'deploy-retry-')),
        // a developer's GIT_AUTHOR_NAME or a hook's GIT_DIR would reach into the repositories
        env    = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
        runner = cwd => args => {
            const {status, stderr, stdout} = spawnSync('git', args, {cwd, encoding: 'utf8', env});

            if (status !== 0) {
                throw new Error(stderr);
            }

            return stdout;
        },
        git    = runner(root),
        person = runner(join(root, 'person'));

    try {
        git(['init', '--quiet', '--bare', '--initial-branch', 'main', 'origin']);
        git(['clone', '--quiet', 'origin', 'person']);
        person(['config', 'user.name', 'person']);
        person(['config', 'user.email', 'person@example.com']);
        person(['checkout', '--quiet', '-B', 'main']);
        writeFileSync(join(root, 'person', 'index.html'), 'site');
        person(['add', '--all']);
        person(['commit', '--quiet', '--message', 'the site']);
        person(['push', '--quiet', 'origin', 'main']);
        git(['clone', '--quiet', '--depth', '1', `file://${join(root, 'origin')}`, 'job']);

        callback({head: person(['rev-parse', 'HEAD']).trim(), job: runner(join(root, 'job')), origin: runner(join(root, 'origin')), person});
    } finally {
        rmSync(root, {force: true, recursive: true});
    }
}

/**
 * @summary Runs the command and returns its exit code and what it logged.
 * @param {Object} options
 * @returns {{code: Number, lines: String[]}}
 */
function runMain(options) {
    const lines = [];

    return {code: main({argv: [], env: {}, log: line => lines.push(line), ...options}), lines};
}

test('no run, a running deploy and a successful one need nothing', () => {
    assert.deepEqual(decideFor([]), {action: 'idle', attempts: 0});
    assert.deepEqual(decideFor([deployRun('', {status: 'in_progress'}), deployRun('failure')]), {action: 'wait', attempts: 0});
    assert.deepEqual(decideFor([deployRun('success'), deployRun('failure')]), {action: 'live', attempts: 0});
});

test('a failed deploy after a successful build is retried', () => {
    assert.deepEqual(decideFor([deployRun('failure')]), {action: 'retry', attempts: 1});
});

test('a failed or timed-out build is never retried', () => {
    for (const build of ['failure', 'timed_out']) {
        assert.deepEqual(decideFor([deployRun('failure', {jobs: {build, deploy: 'skipped'}})]), {action: 'build-failed', attempts: 0});
    }
});

test('a run that ended without a failed deploy is not retried', () => {
    assert.deepEqual(decideFor([deployRun('cancelled'), deployRun('failure')]), {action: 'other', attempts: 0});
    assert.deepEqual(decideFor([deployRun('failure', {jobs: {}})]), {action: 'other', attempts: 0});
});

test('a run of an older commit than the source head is not retried', () => {
    assert.deepEqual(decideFor([deployRun('failure', {headSha: 'old'})]), {action: 'stale', attempts: 0});
});

test('failed deploys in a row count across commits, back to the last one that landed', () => {
    const runs = [
        deployRun('failure'), deployRun('cancelled', {headSha: 'b'}), deployRun('failure', {headSha: 'c'}), deployRun('failure', {headSha: 'd'}),
        deployRun('success', {headSha: 'e'}), deployRun('failure', {headSha: 'f'})
    ];

    assert.deepEqual(decideFor(runs), {action: 'retry', attempts: 3});
});

test('a history that is cut off before a landed deploy or the cap retries nothing', () => {
    const
        runs    = [deployRun('failure'), deployRun('failure', {headSha: 'b'})],
        cutOff  = (list, maxAttempts) => decide({head: 'aaa', jobsOf: run => run.jobs, maxAttempts, runs: list, truncated: true});

    assert.deepEqual(cutOff(runs, 24), {action: 'unknown', attempts: 2});
    assert.deepEqual(cutOff([...runs, deployRun('success', {headSha: 'c'})], 24), {action: 'retry', attempts: 2});
    assert.deepEqual(cutOff(runs, 2), {action: 'gave-up', attempts: 2});
});

test('only failed runs are looked up', () => {
    const looked = [], runs = [deployRun('failure'), deployRun('cancelled', {headSha: 'b'}), deployRun('skipped', {headSha: 'c'}), deployRun('failure', {headSha: 'd'})];

    decide({head: 'aaa', jobsOf: run => { looked.push(run.headSha); return run.jobs }, runs});

    assert.deepEqual(looked, ['aaa', 'd']);
});

test('cancelled runs do not use up the cap', () => {
    const runs = [deployRun('failure'), ...Array.from({length: 23}, () => deployRun('cancelled'))];

    assert.deepEqual(decideFor(runs, 24), {action: 'retry', attempts: 1});
});

test('the cap ends the retries', () => {
    const runs = [deployRun('failure'), deployRun('failure', {headSha: 'b'}), deployRun('failure', {headSha: 'c'})];

    assert.deepEqual(decideFor(runs, 4), {action: 'retry',   attempts: 3});
    assert.deepEqual(decideFor(runs, 3), {action: 'gave-up', attempts: 3});
});

test('the command pushes one empty commit onto the head whose deploy failed', () => {
    withRepository(({head, job, origin}) => {
        const
            {code, lines} = runMain({gh: fakeGh(() => origin(['rev-parse', 'main']).trim(), [deployRun('failure', {headSha: head})]), git: job}),
            [commit, parent, subject, author] = origin(['log', '-1', '--format=%H%n%P%n%s%n%an', 'main']).trim().split('\n');

        assert.equal(code, 0);
        assert.notEqual(commit, head);
        assert.equal(parent, head);
        assert.equal(origin(['rev-parse', 'main^{tree}']), origin(['rev-parse', `${head}^{tree}`]));
        assert.equal(subject, `chore(deploy): deploy again after the stalled deploy of ${head.slice(0, 10)} (#284)`);
        assert.equal(author, 'github-actions[bot]');
        assert.deepEqual(lines, [`1 deploy(s) in a row failed, the last one of ${head.slice(0, 10)}. An empty commit is pushed to deploy again.`]);
    });
});

test('a site that deploy.yml publishes is watched through its runs, and the retry starts it for the new commit', () => {
    withRepository(({head, job, origin}) => {
        const
            started  = [],
            readHead = () => origin(['rev-parse', 'main']).trim(),
            gh       = fakeGh(readHead, [deployRun('failure', {headSha: head})], {started, type: 'workflow'}),
            {code}   = runMain({gh, git: job});

        assert.equal(code, 0);
        assert.notEqual(readHead(), head);
        assert.deepEqual(started, [readHead()]);
    });
});

test('deploy.yml is not started when the branch moved first', () => {
    const started = [], git = () => 'bbb\n';

    runMain({gh: fakeGh(() => 'aaa', [deployRun('failure')], {started, type: 'workflow'}), git});
    assert.deepEqual(started, []);
});

test('--dry-run reports the retry and pushes nothing', () => {
    withRepository(({head, job, origin}) => {
        const {code, lines} = runMain({argv: ['--dry-run'], gh: fakeGh(() => head, [deployRun('failure', {headSha: head})]), git: job});

        assert.equal(code, 0);
        assert.equal(origin(['rev-parse', 'main']).trim(), head);
        assert.match(lines[0], /An empty commit would be pushed to deploy again\.$/);
    });
});

test('nothing is pushed over a branch that moved, before the checkout or just before the push', () => {
    for (const movesBeforeCheckout of [true, false]) {
        withRepository(({head, job, origin, person}) => {
            const
                move = () => {
                    person(['commit', '--quiet', '--allow-empty', '--message', 'a merge']);
                    person(['push', '--quiet', 'origin', 'main']);
                },
                git  = args => {
                    if (!movesBeforeCheckout && args[0] === 'push') {
                        move();
                    }

                    return job(args);
                };

            if (movesBeforeCheckout) {
                move();
                job(['fetch', '--quiet', 'origin', 'main']);
                job(['reset', '--quiet', '--hard', 'FETCH_HEAD']);
            }

            // the first read still names the old head, as a branch that moves in between does
            const
                heads         = [head],
                readHead      = () => heads.shift() ?? origin(['rev-parse', 'main']).trim(),
                {code, lines} = runMain({gh: fakeGh(readHead, [deployRun('failure', {headSha: head})]), git});

            assert.equal(code, 0);
            assert.equal(origin(['log', '-1', '--format=%s', 'main']).trim(), 'a merge');
            assert.deepEqual(lines, [`main moved past ${head.slice(0, 10)}, whose deploy failed. Nothing is pushed, because the newer commit has its own deploy.`]);
        });
    }
});

test('a push that fails for another reason fails the command', () => {
    withRepository(({head, job, origin}) => {
        const git = args => {
            if (args[0] === 'push') {
                throw new Error('remote: Permission denied');
            }

            return job(args);
        };

        assert.throws(() => runMain({gh: fakeGh(() => head, [deployRun('failure', {headSha: head})]), git}), /Permission denied/);
        assert.equal(origin(['rev-parse', 'main']).trim(), head);
    });
});

test('at the cap the command ends red and pushes nothing, however many cancelled runs lie between, and one below it pushes', () => {
    const
        failed    = Array.from({length: 24}, (_, index) => deployRun('failure', {headSha: index ? `older-${index}` : 'aaa'})),
        cancelled = count => Array.from({length: count}, (_, index) => deployRun('cancelled', {headSha: `cancelled-${index}`}));

    for (const [between, failures, expected] of [
        [177, 24, {code: 1, pushes: 0, line: /^::error::24 deploys in a row failed, the last one of aaa\./}],
        [177, 23, {code: 0, pushes: 1, line: /^23 deploy\(s\) in a row failed/}],
        [990, 24, {code: 1, pushes: 0, line: /^::error::At least 10 deploys in a row failed, .* the cap of 24 may be spent and nothing is pushed\.$/}]
    ]) {
        const
            calls         = [],
            git           = args => { calls.push(args); return args[0] === 'rev-parse' ? 'aaa\n' : '' },
            {code, lines} = runMain({gh: fakeGh(() => 'aaa', [failed[0], ...cancelled(between), ...failed.slice(1, failures)]), git});

        assert.equal(code, expected.code, String(between));
        assert.equal(calls.filter(([command]) => command === 'push').length, expected.pushes, String(between));
        assert.match(lines[0], expected.line);
    }
});

test('the command pushes nothing while the head has no deploy run of its own', () => {
    const
        git           = args => { throw new Error(`Unexpected git call: ${args.join(' ')}`) },
        {code, lines} = runMain({gh: fakeGh(() => 'bbb', [deployRun('failure')]), git});

    assert.equal(code, 0);
    assert.deepEqual(lines, ['The newest deploy run is of aaa, and main is at bbb, so nothing is pushed.']);
});
