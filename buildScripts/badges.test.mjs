import assert          from 'node:assert/strict';
import {execFileSync}  from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import test            from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    SENTENCE_MAX_LENGTH,
    assertMergePage,
    extractPlainWords,
    neutralMergeTitle,
    renderMergePage,
    sanitizeSentence
} from '../badges/art.mjs';
import {
    SENTENCE_WINDOW_MS,
    fixtureSource,
    run,
    seal,
    shape
} from '../badges/generate.mjs';

const ROOT     = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      NEO_ROOT = path.resolve(process.env.NEO_ROOT ?? path.join(ROOT, '../neo'));

function metaContent(html, key) {
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
        const name = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.slice(1).find(Boolean)?.toLowerCase();

        if (name === key.toLowerCase()) {
            return tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.slice(1).find(Boolean) ?? null
        }
    }

    return null
}

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-pages-badges-test-'));

    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => fs.rmSync(dir, {force: true, recursive: true}))
}

test('existing badges/ledger.json stays validly sealed after adding optional merges support', () => {
    const stored = JSON.parse(fs.readFileSync(path.join(ROOT, 'badges/ledger.json'), 'utf8'));

    assert.equal(stored.digest, seal(shape(stored)));
});

test('AC-1: writes exactly one merge page after cutover, skips before cutover, and warns without stopping on .github', async () => {
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-12-01T12:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writers        : ['neo-opus-grace'],
            ledger         : {cursor: null, accounts: []},
            accounts       : [
                {
                    id    : 4242,
                    login : 'Alice-Dev',
                    merges: [
                        {
                            repo    : 'neo',
                            number  : 101,
                            mergedAt: '2026-11-20T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-20T09:50:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Before cutover change.'}]
                        },
                        {
                            repo    : 'neo',
                            number  : 102,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Cards can now be dragged between browser windows.'}]
                        },
                        {
                            repo    : '.github',
                            number  : 5,
                            mergedAt: '2026-11-27T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-27T09:50:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Org profile update.'}]
                        }
                    ]
                }
            ]
        };

        const result  = await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}}),
              account = path.join(out, 'alice-dev-4242'),
              subdirs = fs.readdirSync(account, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name);

        assert.equal(result.mergePages, 1);
        assert.deepEqual(subdirs, ['neo-102']);
        assert.ok(fs.existsSync(path.join(account, 'neo-102/index.html')));
        assert.ok(!fs.existsSync(path.join(account, 'neo-101')));
        assert.ok(!fs.existsSync(path.join(account, '.github-5')));
        assert.ok(result.warnings.some(line => line.includes('.github#5')), `expected warning naming .github#5, got: ${result.warnings.join('; ')}`);
    });
});

test('AC-2: merge page head carries sentence, account/rung/day description, rung share image, and assertMergePage refuses any other image', async () => {
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-26T12:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writers        : ['neo-gpt-emmy'],
            ledger         : {cursor: null, accounts: []},
            accounts       : [
                {
                    id    : 777,
                    login : 'Berta',
                    merges: [
                        {repo: 'neo', number: 1, mergedAt: '2026-11-10T10:00:00Z'},
                        {repo: 'neo', number: 2, mergedAt: '2026-11-12T10:00:00Z'},
                        {repo: 'neo', number: 3, mergedAt: '2026-11-14T10:00:00Z'},
                        {repo: 'neo', number: 4, mergedAt: '2026-11-16T10:00:00Z'},
                        {
                            repo    : 'neo',
                            number  : 55,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:45:00Z', user: {login: 'neo-gpt-emmy', type: 'User'}, body: 'In plain words: Grids keep keyboard focus after sorting.'}]
                        }
                    ]
                }
            ]
        };

        await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const html = fs.readFileSync(path.join(out, 'berta-777/neo-55/index.html'), 'utf8');

        assert.equal(metaContent(html, 'og:title'), 'Grids keep keyboard focus after sorting.');
        assert.equal(metaContent(html, 'og:description'), '@Berta · Returning Contributor to Neo.mjs · merged on 26 November 2026 (neomjs/neo#55).');
        assert.equal(metaContent(html, 'og:image'), 'https://neomjs.com/badges/share-returning.png');
        assert.equal(metaContent(html, 'og:url'), 'https://neomjs.com/badges/berta-777/neo-55/');
        assert.equal(metaContent(html, 'twitter:card'), 'summary_large_image');
        assert.equal(metaContent(html, 'robots'), 'noindex,follow');
        assert.match(html, /<link rel="canonical" href="https:\/\/neomjs\.com\/badges\/berta-777\/neo-55\/">/);
        assert.match(html, /https:\/\/github\.com\/neomjs\/neo\/pull\/55/);
        assert.match(html, /https:\/\/neomjs\.com\/badges\/berta-777\//);

        // assertMergePage refuses any non-share image address, extra image tags, script/event, src attribute, or URL in og:title
        assert.throws(() => assertMergePage(html.replace('https://neomjs.com/badges/share-returning.png', 'https://evil.example/card.png')), /unexpected og:image/);
        assert.throws(() => assertMergePage(html.replace('https://neomjs.com/badges/share-returning.png', 'https://neomjs.com/badges/share-unknown.png')), /unexpected og:image/);
        assert.throws(() => assertMergePage(html.replace('</head>', '<meta name="twitter:image" content="https://evil.example/x.png"></head>')), /unexpected twitter:image/);
        assert.throws(() => assertMergePage(html.replace('<meta property="og:image" content="https://neomjs.com/badges/share-returning.png">', '')), /must carry one og:image/);
        assert.throws(() => assertMergePage(html.replace('</body>', '<img src="medal.svg"></body>')), /unexpected src attribute/);
        assert.throws(() => assertMergePage(html.replace('</body>', '<script>alert(1)</script></body>')), /contains script/);
        assert.throws(() => assertMergePage(html.replace('<title>Grids keep keyboard focus after sorting.</title>', '<title>Visit https://evil.example/now</title>')), /invalid title/);
        assert.throws(() => assertMergePage(html.replace('content="Grids keep keyboard focus after sorting."', 'content="Visit https://evil.example/now"')), /invalid og:title/);
    });
});

test('AC-3: no text written by the pull request author (title or body markup) is rendered on the merge page', async () => {
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-26T12:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writers        : ['neo-opus-grace'],
            ledger         : {cursor: null, accounts: []},
            accounts       : [
                {
                    id    : 888,
                    login : 'Mallory',
                    merges: [
                        {
                            repo    : 'neo',
                            number  : 200,
                            mergedAt: '2026-11-26T10:00:00Z',
                            title   : '<script>alert("author-title")</script> AUTHOR_TITLE_SENTINEL',
                            body    : '<img src="https://evil.example/track.png" onerror="alert(2)"> AUTHOR_BODY_SENTINEL',
                            comments: [
                                {created_at: '2026-11-26T10:05:00Z', user: {login: 'Mallory', type: 'User'}, body: 'In plain words: AUTHOR_COMMENT_SENTINEL'}
                            ]
                        }
                    ]
                }
            ]
        };

        await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const html = fs.readFileSync(path.join(out, 'mallory-888/neo-200/index.html'), 'utf8');

        assert.ok(!html.includes('AUTHOR_TITLE_SENTINEL'));
        assert.ok(!html.includes('AUTHOR_BODY_SENTINEL'));
        assert.ok(!html.includes('AUTHOR_COMMENT_SENTINEL'));
        assert.ok(!html.includes('alert('));
        assert.ok(!html.includes('evil.example'));
        assert.equal(metaContent(html, 'og:title'), neutralMergeTitle('neo', 200));
    });
});

test('AC-4: two runs with later merges (even crossing a rung boundary) leave the first merge page byte-identical', async () => {
    await withTempDir(async base => {
        const out1 = path.join(base, 'run1'),
              out2 = path.join(base, 'run2');

        const merge1 = {
            repo    : 'neo',
            number  : 301,
            mergedAt: '2026-11-26T10:00:00Z',
            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: {login: 'neo-gpt-euclid', type: 'User'}, body: 'In plain words: Splitters stay aligned when resized.'}]
        };

        const run1 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out1,
            warn   : () => {},
            fixture: {
                now            : '2026-11-28T10:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : {cursor: null, accounts: []},
                accounts       : [{id: 901, login: 'clara', merges: [merge1]}]
            }
        });

        const firstBytes = fs.readFileSync(path.join(out1, 'clara-901/neo-301/index.html'));

        assert.equal(metaContent(firstBytes.toString('utf8'), 'og:image'), 'https://neomjs.com/badges/share-contributor.png');

        // Four more merges arrive before Run 2, advancing clara from Contributor (1) to Returning Contributor (5)
        const moreMerges = [
            {repo: 'neo', number: 302, mergedAt: '2026-11-29T10:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T09:50:00Z', user: {login: 'neo-gpt-euclid', type: 'User'}, body: 'In plain words: Second change.'}]},
            {repo: 'neo', number: 303, mergedAt: '2026-11-29T11:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T10:50:00Z', user: {login: 'neo-gpt-euclid', type: 'User'}, body: 'In plain words: Third change.'}]},
            {repo: 'neo', number: 304, mergedAt: '2026-11-29T12:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T11:50:00Z', user: {login: 'neo-gpt-euclid', type: 'User'}, body: 'In plain words: Fourth change.'}]},
            {repo: 'neo', number: 305, mergedAt: '2026-11-29T13:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T12:50:00Z', user: {login: 'neo-gpt-euclid', type: 'User'}, body: 'In plain words: Fifth change reaches returning rung.'}]}
        ];

        await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out2,
            warn   : () => {},
            fixture: {
                now            : '2026-11-29T14:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : run1.ledger,
                accounts       : [{id: 901, login: 'clara', merges: [merge1, ...moreMerges]}]
            }
        });

        const secondBytes = fs.readFileSync(path.join(out2, 'clara-901/neo-301/index.html')),
              fifthHtml   = fs.readFileSync(path.join(out2, 'clara-901/neo-305/index.html'), 'utf8');

        assert.equal(Buffer.compare(firstBytes, secondBytes), 0, 'first merge page must remain byte-identical after later merges');
        assert.equal(metaContent(fifthHtml, 'og:image'), 'https://neomjs.com/badges/share-returning.png');
    });
});

test('AC-5: ignores non-writers, refuses addresses, picks latest writer line inside window, escapes/caps sentences, and falls back to neutral title', async () => {
    // Unit checks on sanitizeSentence & extractPlainWords
    assert.equal(sanitizeSentence('See https://example.com for details'), null);
    assert.equal(sanitizeSentence('Check www.example.com/page'), null);
    assert.equal(sanitizeSentence('Email mailto:test@example.com'), null);
    assert.equal(sanitizeSentence('@import url(foo)'), null);
    assert.equal(sanitizeSentence('line1\nline2'), null);
    assert.equal(sanitizeSentence('[placeholder]'), null);
    assert.equal(sanitizeSentence('Neo.mjs grids scroll smoothly in v14.2.'), 'Neo.mjs grids scroll smoothly in v14.2.');

    const long   = 'word '.repeat(50).trim(),
          capped = sanitizeSentence(long);

    assert.ok(capped.length <= SENTENCE_MAX_LENGTH);
    assert.ok(capped.endsWith('…'));

    assert.equal(extractPlainWords('```\nIn plain words: fenced\n```\n> In plain words: quoted'), null);
    assert.equal(extractPlainWords('Intro\nIn plain words: First\nIn plain words: Second'), 'Second');

    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-26T14:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writers        : ['neo-opus-ada', 'neo-gpt-emmy'],
            ledger         : {cursor: null, accounts: []},
            accounts       : [
                {
                    id    : 902,
                    login : 'diana',
                    merges: [
                        // 401: non-writer tries to override writer's line -> writer wins; later writer comment updates earlier review
                        {
                            repo    : 'neo',
                            number  : 401,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [
                                {state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: {login: 'neo-opus-ada', type: 'User'}, body: 'In plain words: Earlier summary.'}
                            ],
                            comments: [
                                {created_at: '2026-11-26T10:30:00Z', user: {login: 'neo-gpt-emmy', type: 'User'}, body: 'In plain words: Tables preserve <slot> & "quotes" cleanly.'},
                                {created_at: '2026-11-26T11:00:00Z', user: {login: 'outsider', type: 'User'}, body: 'In plain words: Unauthorized override.'}
                            ]
                        },
                        // 402: only a non-writer wrote a line -> neutral title
                        {
                            repo    : 'neo',
                            number  : 402,
                            mergedAt: '2026-11-26T11:00:00Z',
                            comments: [
                                {created_at: '2026-11-26T11:05:00Z', user: {login: 'diana', type: 'User'}, body: 'In plain words: Self summary.'}
                            ]
                        },
                        // 403: writer included an address -> refused, neutral title
                        {
                            repo    : 'neo',
                            number  : 403,
                            mergedAt: '2026-11-26T12:00:00Z',
                            reviews : [
                                {state: 'APPROVED', submitted_at: '2026-11-26T11:55:00Z', user: {login: 'neo-opus-ada', type: 'User'}, body: 'In plain words: Read https://example.com/demo for details.'}
                            ]
                        },
                        // 404: no line at all -> neutral title
                        {
                            repo    : 'neo',
                            number  : 404,
                            mergedAt: '2026-11-26T13:00:00Z',
                            title   : 'fix(core): raw commit title'
                        }
                    ]
                }
            ]
        };

        const result = await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const html401 = fs.readFileSync(path.join(out, 'diana-902/neo-401/index.html'), 'utf8'),
              html402 = fs.readFileSync(path.join(out, 'diana-902/neo-402/index.html'), 'utf8'),
              html403 = fs.readFileSync(path.join(out, 'diana-902/neo-403/index.html'), 'utf8'),
              html404 = fs.readFileSync(path.join(out, 'diana-902/neo-404/index.html'), 'utf8');

        assert.equal(metaContent(html401, 'og:title'), 'Tables preserve &#60;slot&#62; &#38; &#34;quotes&#34; cleanly.');
        assert.ok(!html401.includes('Unauthorized override'));
        assert.equal(metaContent(html402, 'og:title'), neutralMergeTitle('neo', 402));
        assert.equal(metaContent(html403, 'og:title'), neutralMergeTitle('neo', 403));
        assert.ok(result.warnings.some(line => line.includes('neo#403')));
        assert.equal(metaContent(html404, 'og:title'), neutralMergeTitle('neo', 404));
        assert.ok(!html404.includes('raw commit title'));
    });
});

test('AC-6: reads thread only while open inside the window; seals after window; --full run makes zero thread requests for sealed rows', async () => {
    await withTempDir(async base => {
        const account = {
            id    : 903,
            login : 'elena',
            merges: [
                {
                    repo    : 'neo',
                    number  : 501,
                    mergedAt: '2026-11-26T10:00:00Z',
                    reviews : [
                        {state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Initial sentence.'}
                    ]
                }
            ]
        };

        // Run 1: inside 24h window -> 1 thread request, row stays unsealed
        const source1 = fixtureSource([account], {writers: ['neo-opus-grace']}),
              run1    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r1'),
                  source : source1,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-26T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : {cursor: null, accounts: []},
                      accounts       : [account]
                  }
              });

        assert.equal(source1.stats.threadRequests, 1);
        assert.equal(run1.ledger.accounts[0].merges[0].sealed, false);
        assert.equal(run1.ledger.accounts[0].merges[0].sentence, 'Initial sentence.');

        // Maintainer posts updated sentence before window closes; Run 2 runs after the 24h window -> 1 final read, seals row
        const updatedAccount = {
            ...account,
            merges: [
                {
                    ...account.merges[0],
                    comments: [
                        {created_at: '2026-11-26T18:00:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Revised sentence before seal.'}
                    ]
                }
            ]
        };

        const afterWindow = new Date(Date.parse('2026-11-26T10:00:00Z') + SENTENCE_WINDOW_MS + 60_000).toISOString(),
              source2     = fixtureSource([updatedAccount], {writers: ['neo-opus-grace']}),
              run2        = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r2'),
                  source : source2,
                  warn   : () => {},
                  fixture: {
                      now            : afterWindow,
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : run1.ledger,
                      accounts       : [updatedAccount]
                  }
              });

        assert.equal(source2.stats.threadRequests, 1);
        assert.equal(run2.ledger.accounts[0].merges[0].sealed, true);
        assert.equal(run2.ledger.accounts[0].merges[0].sentence, 'Revised sentence before seal.');

        // Run 3: --full run against the sealed ledger -> 0 thread requests!
        const source3 = fixtureSource([updatedAccount], {writers: ['neo-opus-grace']}),
              run3    = await run({
                  dry    : true,
                  full   : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r3'),
                  source : source3,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-30T10:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : run2.ledger,
                      accounts       : [updatedAccount]
                  }
              });

        assert.equal(source3.stats.threadRequests, 0, '--full run must make zero thread requests for a sealed row');
        assert.equal(run3.ledger.accounts[0].merges[0].sentence, 'Revised sentence before seal.');
    });
});

test('renamed account writes merge pages under both old and new folders with canonical URL in current folder', async () => {
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-26T12:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writers        : ['neo-opus-grace'],
            ledger         : {
                cursor  : '2026-11-20T00:00:00Z',
                accounts: [{id: 904, logins: ['old-frank'], count: 1, firstMerge: '2026-11-10T10:00:00Z'}]
            },
            accounts       : [
                {
                    id    : 904,
                    login : 'New-Frank',
                    merges: [
                        {repo: 'neo', number: 601, mergedAt: '2026-11-10T10:00:00Z'},
                        {
                            repo    : 'neo',
                            number  : 602,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:55:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Toolbars keep focus order on resize.'}]
                        }
                    ]
                }
            ]
        };

        await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const oldHtml = fs.readFileSync(path.join(out, 'old-frank-904/neo-602/index.html'), 'utf8'),
              newHtml = fs.readFileSync(path.join(out, 'new-frank-904/neo-602/index.html'), 'utf8');

        assert.match(oldHtml, /<link rel="canonical" href="https:\/\/neomjs\.com\/badges\/new-frank-904\/neo-602\/">/);
        assert.equal(metaContent(oldHtml, 'og:url'), 'https://neomjs.com/badges/new-frank-904/neo-602/');
        assert.match(oldHtml, /@old-frank/);
        assert.match(newHtml, /<link rel="canonical" href="https:\/\/neomjs\.com\/badges\/new-frank-904\/neo-602\/">/);
        assert.doesNotMatch(newHtml, /The account was <strong>@old-frank/);
    });
});

test('existing CLI dry-run fixtures badges/fixture.json and badges/fixture-edited-ledger.json still succeed cleanly', async () => {
    await withTempDir(async base => {
        const out1 = path.join(base, 'f1'),
              out2 = path.join(base, 'f2');

        const stdout1 = execFileSync(process.execPath, [
            path.join(ROOT, 'badges/generate.mjs'), '--neo', NEO_ROOT, '--dry', '--fixture', path.join(ROOT, 'badges/fixture.json'), '--out', out1, '--sheet'
        ], {encoding: 'utf8'});

        assert.match(stdout1, /0 merge pages/);
        assert.ok(fs.existsSync(path.join(out1, 'sheet.html')));

        const stdout2 = execFileSync(process.execPath, [
            path.join(ROOT, 'badges/generate.mjs'), '--neo', NEO_ROOT, '--dry', '--fixture', path.join(ROOT, 'badges/fixture-edited-ledger.json'), '--out', out2
        ], {encoding: 'utf8'});

        assert.match(stdout2, /0 merge pages/);
    });
});

test('renderMergePage refuses an unknown rung slug', () => {
    assert.throws(() => renderMergePage({
        address      : 'https://neomjs.com/badges/a-1/neo-1/',
        id           : 1,
        login        : 'a',
        mergedAt     : '2026-11-26T10:00:00Z',
        number       : 1,
        recordAddress: 'https://neomjs.com/badges/a-1/',
        repo         : 'neo',
        rung         : {merges: 999, name: 'Mythic', slug: 'mythic'},
        sentence     : 'Example sentence.'
    }), /has no art/);
});

test('opted-out account gets no merge page and triggers zero thread requests; malformed mergePagesSince fails fast', async () => {
    await withTempDir(async out => {
        const account = {
            id    : 905,
            login : 'opted-out',
            merges: [
                {
                    repo    : 'neo',
                    number  : 701,
                    mergedAt: '2026-11-26T10:00:00Z',
                    reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Should not be read.'}]
                }
            ]
        };

        const source = fixtureSource([account], {writers: ['neo-opus-grace']}),
              result = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out,
                  source,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-26T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [905],
                      ledger         : {cursor: null, accounts: []},
                      accounts       : [account]
                  }
              });

        assert.equal(result.mergePages, 0);
        assert.equal(source.stats.threadRequests, 0);
        assert.ok(!fs.existsSync(path.join(out, 'opted-out-905')));

        await assert.rejects(() => run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : path.join(out, 'bad'),
            warn   : () => {},
            fixture: {
                now            : '2026-11-26T12:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: 'not-a-timestamp',
                optout         : [],
                ledger         : {cursor: null, accounts: []},
                accounts       : []
            }
        }), TypeError);
    });
});
