import assert                                                               from 'node:assert/strict';
import {spawnSync}                                                          from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                             from 'node:os';
import {dirname, join, resolve}                                             from 'node:path';
import process                                                              from 'node:process';
import test                                                                 from 'node:test';
import {fileURLToPath}                                                      from 'node:url';
import {
    oneYearAnniversaryMs,
    parseStrictIsoMs,
    validateContributorsData,
    validateContributorsDir,
    validatePaused,
    validatePolicy,
    validateRegulars
}                                                                           from './validateContributors.mjs';

const
    HERE             = dirname(fileURLToPath(import.meta.url)),
    CONTRIBUTORS_DIR = resolve(HERE, '..', 'contributors'),
    VALIDATOR_BIN    = resolve(HERE, 'validateContributors.mjs'),
    TEST_FILE        = resolve(HERE, 'contributors.test.mjs');

/**
 * @summary Builds the canonical launch `policy.json` fixture for unit and workflow tests.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function makePolicy(overrides = {}) {
    return {
        schemaVersion          : 1,
        since                  : '2027-01-01T00:00:00Z',
        maxTicketsPerDay       : 3,
        maxOpenTickets         : 3,
        maxReleasedPushesPerDay: 3,
        heldPrAutoCloseDays    : 7,
        maxRefusalsPerDay      : 2,
        goodFirstIssueMaxMerges: 5,
        offeredLabels          : ['good first issue', 'help wanted', 'help appreciated'],
        protectedFiles         : [
            '.github/**',
            'package.json',
            'package-lock.json',
            'buildScripts/**',
            '.husky/**',
            'test/playwright/playwright.config.*'
        ],
        ...overrides
    }
}

/**
 * @summary Builds a valid regular contributor entry.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function makeRegular(overrides = {}) {
    return {
        id         : 12345,
        login      : 'example-regular',
        evidenceUrl: 'https://github.com/neomjs/neo/discussions/25422',
        proposedBy : 'neo-opus-ada',
        approvedBy : 'neo-gemini-maryam',
        since      : '2027-01-01T00:00:00Z',
        until      : '2028-01-01T00:00:00Z',
        ...overrides
    }
}

/**
 * @summary Builds a valid paused account entry.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function makePaused(overrides = {}) {
    return {
        id       : 67890,
        login    : 'example-paused',
        since    : '2027-01-02T00:00:00Z',
        reason   : 'Repeated claims after daily refusal limit',
        decidedBy: ['neo-opus-ada', 'neo-gpt-emmy'],
        ...overrides
    }
}

/**
 * @summary Stages a disposable checkout layout mirroring `buildScripts/` and `contributors/` under `root`.
 * @param {String} root
 * @param {Object} data
 * @param {Object} data.policy
 * @param {Array}  data.regulars
 * @param {Array}  data.paused
 * @returns {{buildScriptsDir: String, contributorsDir: String}}
 */
function stageCheckout(root, {paused, policy, regulars}) {
    const
        buildScriptsDir = join(root, 'buildScripts'),
        contributorsDir = join(root, 'contributors');

    mkdirSync(buildScriptsDir, {recursive: true});
    mkdirSync(contributorsDir, {recursive: true});
    copyFileSync(VALIDATOR_BIN, join(buildScriptsDir, 'validateContributors.mjs'));
    copyFileSync(TEST_FILE, join(buildScriptsDir, 'contributors.test.mjs'));
    writeFileSync(join(contributorsDir, 'policy.json'), JSON.stringify(policy, null, 4));
    writeFileSync(join(contributorsDir, 'regulars.json'), JSON.stringify(regulars, null, 4));
    writeFileSync(join(contributorsDir, 'paused.json'), JSON.stringify(paused, null, 4));

    return {buildScriptsDir, contributorsDir}
}

test('live contributors/ files pass schema and cross-list validation without pinning mutable list emptiness (AC-1)', () => {
    const result = validateContributorsDir(CONTRIBUTORS_DIR);

    assert.equal(result.ok, true, result.errors.join('; '));

    const
        policy   = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'policy.json'), 'utf8')),
        regulars = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'regulars.json'), 'utf8')),
        paused   = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'paused.json'), 'utf8'));

    assert.equal(policy.schemaVersion, 1);
    assert.ok(parseStrictIsoMs(policy.since) !== null);
    assert.ok(Array.isArray(regulars));
    assert.ok(Array.isArray(paused))
});

test('launch fixture covers initial policy defaults and empty lists independently of mutable files (AC-1)', () => {
    const launch = {
        paused  : [],
        policy  : makePolicy(),
        regulars: []
    };

    const result = validateContributorsData(launch);

    assert.equal(result.ok, true, result.errors.join('; '));
    assert.equal(launch.policy.since, '2027-01-01T00:00:00Z');
    assert.equal(launch.policy.maxTicketsPerDay, 3);
    assert.equal(launch.policy.maxOpenTickets, 3);
    assert.equal(launch.policy.maxReleasedPushesPerDay, 3);
    assert.equal(launch.policy.heldPrAutoCloseDays, 7);
    assert.equal(launch.policy.maxRefusalsPerDay, 2);
    assert.equal(launch.policy.goodFirstIssueMaxMerges, 5);
    assert.deepEqual(launch.policy.offeredLabels, ['good first issue', 'help wanted', 'help appreciated']);
    assert.deepEqual(launch.policy.protectedFiles, [
        '.github/**',
        'package.json',
        'package-lock.json',
        'buildScripts/**',
        '.husky/**',
        'test/playwright/playwright.config.*'
    ])
});

test('both workflow commands accept the first valid regular and first valid pause without editing tests, and reject overlap (AC-2)', () => {
    if (process.env.NEO_PAGES_SKIP_WORKFLOW_REPLAY === '1') return;

    const
        tmpRoot   = mkdtempSync(join(tmpdir(), 'neo-pages-workflow-')),
        replayEnv = {...process.env, NEO_PAGES_SKIP_WORKFLOW_REPLAY: '1'},
        scenarios = [
            {name: 'empty-launch',    paused: [],                               regulars: [],                                          expectOk: true},
            {name: 'first-regular',   paused: [],                               regulars: [makeRegular()],                             expectOk: true},
            {name: 'first-pause',     paused: [makePaused()],                   regulars: [],                                          expectOk: true},
            {name: 'overlap',         paused: [makePaused({id: 42})],           regulars: [makeRegular({id: 42})],                     expectOk: false},
            {name: 'malformed-entry', paused: [makePaused({decidedBy: ['a']})], regulars: [],                                          expectOk: false}
        ];

    delete replayEnv.NODE_TEST_CONTEXT;

    try {
        for (const scenario of scenarios) {
            const checkoutDir = join(tmpRoot, scenario.name);

            stageCheckout(checkoutDir, {
                paused  : scenario.paused,
                policy  : makePolicy(),
                regulars: scenario.regulars
            });

            const
                cliRun  = spawnSync(process.execPath, ['buildScripts/validateContributors.mjs'], {
                    cwd     : checkoutDir,
                    encoding: 'utf8',
                    env     : replayEnv
                }),
                testRun = spawnSync(process.execPath, ['--test', 'buildScripts/contributors.test.mjs'], {
                    cwd     : checkoutDir,
                    encoding: 'utf8',
                    env     : replayEnv
                });

            if (scenario.expectOk) {
                assert.equal(cliRun.status, 0, `${scenario.name} CLI failed: ${cliRun.stderr}`);
                assert.equal(testRun.status, 0, `${scenario.name} test suite failed: ${testRun.stdout}\n${testRun.stderr}`)
            } else {
                assert.equal(cliRun.status, 1, `${scenario.name} CLI should fail`);
                assert.equal(testRun.status, 1, `${scenario.name} test suite should fail`)
            }
        }
    } finally {
        rmSync(tmpRoot, {force: true, recursive: true})
    }
});

test('policy.json fails on missing keys, non-integer numbers, or invalid calendar timestamps (AC-2)', () => {
    const requiredKeys = [
        'since',
        'maxTicketsPerDay',
        'maxOpenTickets',
        'maxReleasedPushesPerDay',
        'heldPrAutoCloseDays',
        'maxRefusalsPerDay',
        'goodFirstIssueMaxMerges',
        'offeredLabels',
        'protectedFiles'
    ];

    for (const key of requiredKeys) {
        const broken = makePolicy();

        delete broken[key];
        const errors = validatePolicy(broken);

        assert.ok(errors.some(msg => msg.includes(`missing required key "${key}"`)), `expected missing-key error for ${key}`)
    }

    assert.ok(validatePolicy(makePolicy({maxTicketsPerDay: '3'})).length > 0);
    assert.ok(validatePolicy(makePolicy({maxOpenTickets: 0})).length > 0);
    assert.ok(validatePolicy(makePolicy({heldPrAutoCloseDays: 7.5})).length > 0);
    assert.ok(validatePolicy(makePolicy({since: '2027-01-01'})).length > 0);
    assert.ok(validatePolicy(makePolicy({since: '2027-02-29T00:00:00Z'})).length > 0);
    assert.ok(validatePolicy(makePolicy({offeredLabels: []})).length > 0);
    assert.ok(validatePolicy(makePolicy({protectedFiles: ['package.json', 'package.json']})).length > 0)
});

test('calendar date parsing and one-year anniversary enforce exact boundaries and leap-year rules (AC-2)', () => {
    // Nonexistent calendar dates must be rejected rather than rolled into March/May.
    assert.equal(parseStrictIsoMs('2027-02-29T00:00:00Z'), null);
    assert.equal(parseStrictIsoMs('2027-04-31T00:00:00Z'), null);
    assert.notEqual(parseStrictIsoMs('2028-02-29T00:00:00Z'), null);

    // Ordinary year: 2027-01-01 -> 2028-01-01 passes; 1 second past or 2028-01-02 fails.
    assert.equal(validateRegulars([makeRegular({
        since: '2027-01-01T00:00:00Z',
        until: '2028-01-01T00:00:00Z'
    })]).errors.length, 0);
    assert.ok(validateRegulars([makeRegular({
        since: '2027-01-01T00:00:00Z',
        until: '2028-01-01T00:00:01Z'
    })]).errors.some(msg => msg.includes('exceed one year')));
    assert.ok(validateRegulars([makeRegular({
        since: '2027-01-01T00:00:00Z',
        until: '2028-01-02T00:00:00Z'
    })]).errors.some(msg => msg.includes('exceed one year')));

    // Leap year control: 2028-01-01 -> 2029-01-01 (366 days) passes; 1 second past fails.
    assert.equal(validateRegulars([makeRegular({
        since: '2028-01-01T00:00:00Z',
        until: '2029-01-01T00:00:00Z'
    })]).errors.length, 0);
    assert.ok(validateRegulars([makeRegular({
        since: '2028-01-01T00:00:00Z',
        until: '2029-01-01T00:00:01Z'
    })]).errors.some(msg => msg.includes('exceed one year')));

    // Valid leap day anniversary clamps Feb 29 -> Feb 28 in the following non-leap year.
    assert.equal(oneYearAnniversaryMs(parseStrictIsoMs('2028-02-29T00:00:00Z')), parseStrictIsoMs('2029-02-28T00:00:00Z'));
    assert.equal(validateRegulars([makeRegular({
        since: '2028-02-29T00:00:00Z',
        until: '2029-02-28T00:00:00Z'
    })]).errors.length, 0);
    assert.ok(validateRegulars([makeRegular({
        since: '2028-02-29T00:00:00Z',
        until: '2029-03-01T00:00:00Z'
    })]).errors.some(msg => msg.includes('exceed one year')));

    // Invalid leap day rejected on both regulars and paused lists.
    assert.ok(validateRegulars([makeRegular({since: '2027-02-29T00:00:00Z'})]).errors.length > 0);
    assert.ok(validatePaused([makePaused({since: '2027-02-29T00:00:00Z'})]).errors.length > 0)
});

test('regulars.json fails on duplicate ids, missing link, missing/overlong end, or single maintainer (AC-2)', () => {
    assert.equal(validateRegulars([makeRegular()]).errors.length, 0);

    const dup = validateRegulars([makeRegular({id: 11}), makeRegular({id: 11, login: 'other'})]);

    assert.ok(dup.errors.some(msg => msg.includes('duplicate account id 11')));
    assert.ok(validateRegulars([makeRegular({evidenceUrl: ''})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({evidenceUrl: 'http://example.com'})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({until: undefined})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({since: '2027-05-01T00:00:00Z', until: '2027-04-01T00:00:00Z'})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({since: '2027-01-01T00:00:00Z', until: '2028-06-01T00:00:00Z'})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({approvedBy: 'neo-opus-ada', proposedBy: 'neo-opus-ada'})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({id: '12345'})]).errors.length > 0)
});

test('paused.json fails on missing second maintainer, duplicate maintainer, missing reason, or duplicate id (AC-2)', () => {
    assert.equal(validatePaused([makePaused()]).errors.length, 0);

    assert.ok(validatePaused([makePaused({decidedBy: ['neo-opus-ada']})]).errors.length > 0);
    assert.ok(validatePaused([makePaused({decidedBy: ['neo-opus-ada', 'neo-opus-ada']})]).errors.length > 0);
    assert.ok(validatePaused([makePaused({reason: '   '})]).errors.length > 0);
    assert.ok(validatePaused([makePaused({id: 99}), makePaused({id: 99, login: 'other'})]).errors.some(msg => msg.includes('duplicate account id 99')))
});

test('cross-list check fails when an account id appears in both regulars.json and paused.json (AC-2)', () => {
    const clean = validateContributorsData({
        paused  : [makePaused({id: 2})],
        policy  : makePolicy(),
        regulars: [makeRegular({id: 1})]
    });

    assert.equal(clean.ok, true);

    const overlap = validateContributorsData({
        paused  : [makePaused({id: 42})],
        policy  : makePolicy(),
        regulars: [makeRegular({id: 42})]
    });

    assert.equal(overlap.ok, false);
    assert.ok(overlap.errors.some(msg => msg.includes('account id 42 appears in both')))
});

test('CLI resolves default contributors directory from filesystem paths containing spaces and matches --dir (AC-2)', () => {
    const
        tmpRoot    = mkdtempSync(join(tmpdir(), 'neo-pages-space-')),
        spacedRoot = join(tmpRoot, 'dir space');

    try {
        const {contributorsDir} = stageCheckout(spacedRoot, {
            paused  : [],
            policy  : makePolicy(),
            regulars: []
        });

        const
            defaultRun  = spawnSync(process.execPath, ['buildScripts/validateContributors.mjs'], {
                cwd     : spacedRoot,
                encoding: 'utf8'
            }),
            explicitRun = spawnSync(process.execPath, ['buildScripts/validateContributors.mjs', '--dir', 'contributors'], {
                cwd     : spacedRoot,
                encoding: 'utf8'
            });

        assert.equal(defaultRun.status, 0, defaultRun.stderr);
        assert.equal(explicitRun.status, 0, explicitRun.stderr);
        assert.equal(defaultRun.stdout.trim(), explicitRun.stdout.trim());
        assert.ok(defaultRun.stdout.includes(contributorsDir));

        writeFileSync(join(contributorsDir, 'policy.json'), JSON.stringify(makePolicy({maxTicketsPerDay: 'three'})));

        const badRun = spawnSync(process.execPath, ['buildScripts/validateContributors.mjs'], {
            cwd     : spacedRoot,
            encoding: 'utf8'
        });

        assert.equal(badRun.status, 1);
        assert.match(badRun.stderr, /maxTicketsPerDay/)
    } finally {
        rmSync(tmpRoot, {force: true, recursive: true})
    }
});
