import assert                               from 'node:assert/strict';
import {spawnSync}                          from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                             from 'node:os';
import {dirname, join, resolve}             from 'node:path';
import process                              from 'node:process';
import test                                 from 'node:test';
import {fileURLToPath}                      from 'node:url';
import {
    validateContributorsData,
    validateContributorsDir,
    validatePaused,
    validatePolicy,
    validateRegulars
}                                           from './validateContributors.mjs';

const
    HERE             = dirname(fileURLToPath(import.meta.url)),
    CONTRIBUTORS_DIR = resolve(HERE, '..', 'contributors'),
    VALIDATOR_BIN    = resolve(HERE, 'validateContributors.mjs');

/**
 * @summary Builds a valid baseline `policy.json` object for mutation tests.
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

test('live contributors/ files pass validation with expected defaults and empty lists (AC-1)', () => {
    const result = validateContributorsDir(CONTRIBUTORS_DIR);

    assert.equal(result.ok, true, result.errors.join('; '));

    const
        policy   = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'policy.json'), 'utf8')),
        regulars = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'regulars.json'), 'utf8')),
        paused   = JSON.parse(readFileSync(join(CONTRIBUTORS_DIR, 'paused.json'), 'utf8'));

    assert.equal(policy.since, '2027-01-01T00:00:00Z');
    assert.equal(policy.maxTicketsPerDay, 3);
    assert.equal(policy.maxOpenTickets, 3);
    assert.equal(policy.maxReleasedPushesPerDay, 3);
    assert.equal(policy.heldPrAutoCloseDays, 7);
    assert.equal(policy.maxRefusalsPerDay, 2);
    assert.equal(policy.goodFirstIssueMaxMerges, 5);
    assert.deepEqual(policy.offeredLabels, ['good first issue', 'help wanted', 'help appreciated']);
    assert.deepEqual(policy.protectedFiles, [
        '.github/**',
        'package.json',
        'package-lock.json',
        'buildScripts/**',
        '.husky/**',
        'test/playwright/playwright.config.*'
    ]);
    assert.deepEqual(regulars, []);
    assert.deepEqual(paused, [])
});

test('policy.json fails on missing keys, non-integer numbers, or bad since timestamp (AC-2)', () => {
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
    assert.ok(validatePolicy(makePolicy({offeredLabels: []})).length > 0);
    assert.ok(validatePolicy(makePolicy({protectedFiles: ['package.json', 'package.json']})).length > 0)
});

test('regulars.json fails on duplicate ids, missing link, missing/overlong end, or single maintainer (AC-2)', () => {
    assert.equal(validateRegulars([makeRegular()]).errors.length, 0);

    // Duplicate id
    const dup = validateRegulars([makeRegular({id: 11}), makeRegular({id: 11, login: 'other'})]);

    assert.ok(dup.errors.some(msg => msg.includes('duplicate account id 11')));

    // Missing or non-https link
    assert.ok(validateRegulars([makeRegular({evidenceUrl: ''})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({evidenceUrl: 'http://example.com'})]).errors.length > 0);

    // Missing end, end before start, or over one year
    assert.ok(validateRegulars([makeRegular({until: undefined})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({since: '2027-05-01T00:00:00Z', until: '2027-04-01T00:00:00Z'})]).errors.length > 0);
    assert.ok(validateRegulars([makeRegular({since: '2027-01-01T00:00:00Z', until: '2028-06-01T00:00:00Z'})]).errors.length > 0);

    // Same maintainer as proposer and approver
    assert.ok(validateRegulars([makeRegular({approvedBy: 'neo-opus-ada', proposedBy: 'neo-opus-ada'})]).errors.length > 0);

    // String id rejected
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

test('CLI returns exit 0 on valid directory and exit 1 on invalid directory (AC-2)', () => {
    const okRun = spawnSync(process.execPath, [VALIDATOR_BIN, '--dir', CONTRIBUTORS_DIR], {encoding: 'utf8'});

    assert.equal(okRun.status, 0, okRun.stderr);

    const badDir = mkdtempSync(join(tmpdir(), 'neo-pages-contributors-'));

    try {
        writeFileSync(join(badDir, 'policy.json'), JSON.stringify(makePolicy({maxTicketsPerDay: 'three'})));
        writeFileSync(join(badDir, 'regulars.json'), '[]');
        writeFileSync(join(badDir, 'paused.json'), '[]');

        const badRun = spawnSync(process.execPath, [VALIDATOR_BIN, '--dir', badDir], {encoding: 'utf8'});

        assert.equal(badRun.status, 1);
        assert.match(badRun.stderr, /maxTicketsPerDay/)
    } finally {
        rmSync(badDir, {force: true, recursive: true})
    }
});
