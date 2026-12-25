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
    containsAddress,
    extractPlainWords,
    neutralMergeTitle,
    renderMergePage,
    sanitizeSentence
} from '../badges/art.mjs';
import {
    SENTENCE_WINDOW_MS,
    fixtureSource,
    githubSource,
    resolveThreadSentence,
    run,
    seal,
    shape
} from '../badges/generate.mjs';

const ROOT     = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      NEO_ROOT = path.resolve(process.env.NEO_ROOT ?? path.join(ROOT, '../neo')),
      WRITER_1 = {id: 10001, login: 'neo-opus-grace', type: 'User'},
      WRITER_2 = {id: 10002, login: 'neo-gpt-emmy',   type: 'User'},
      WRITER_3 = {id: 10003, login: 'neo-gpt-euclid', type: 'User'},
      WRITER_4 = {id: 10004, login: 'neo-opus-ada',   type: 'User'};

function headingText(html) {
    return html.match(/<h1>([^<]*)<\/h1>/i)?.[1] ?? null
}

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

/**
 * @summary A `fetch` response as `githubSource` reads one.
 */
function jsonResponse(status, data) {
    return {ok: status >= 200 && status < 300, status, json: async () => data}
}

/**
 * @summary One page of GitHub's GraphQL answer for the reviews of a pull request.
 */
function reviewPage(nodes, {endCursor = null, hasNextPage = false} = {}) {
    return jsonResponse(200, {data: {repository: {pullRequest: {reviews: {pageInfo: {endCursor, hasNextPage}, nodes}}}}})
}

/**
 * @summary One review node of that answer; `user` null stands for a deleted account.
 */
function reviewNode(user, body, canPush) {
    return {
        state                    : 'APPROVED',
        body,
        submittedAt              : '2026-11-26T09:50:00Z',
        createdAt                : '2026-11-26T09:45:00Z',
        authorCanPushToRepository: canPush,
        author                   : user && {__typename: user.type, databaseId: user.id, login: user.login}
    }
}

test('existing badges/ledger.json stays validly sealed after adding optional merges support', () => {
    const stored = JSON.parse(fs.readFileSync(path.join(ROOT, 'badges/ledger.json'), 'utf8'));

    assert.equal(stored.digest, seal(shape(stored)));
});

test('AC-1: writes exactly one merge page after cutover, skips before cutover, and warns without stopping on .github', async () => {
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-27T12:00:00Z',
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
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-20T09:50:00Z', user: WRITER_1, body: 'In plain words: Before cutover change.'}]
                        },
                        {
                            repo    : 'neo',
                            number  : 102,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Cards can now be dragged between browser windows.'}]
                        },
                        {
                            repo    : '.github',
                            number  : 5,
                            mergedAt: '2026-11-27T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-27T09:50:00Z', user: WRITER_1, body: 'In plain words: Org profile update.'}]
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
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:45:00Z', user: WRITER_2, body: 'In plain words: Grids keep keyboard focus after sorting.'}]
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
                                {created_at: '2026-11-26T10:05:00Z', user: {id: 888, login: 'Mallory', type: 'User'}, body: 'In plain words: AUTHOR_COMMENT_SENTINEL'}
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
            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_3, body: 'In plain words: Splitters stay aligned when resized.'}]
        };

        const run1 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out1,
            warn   : () => {},
            fixture: {
                now            : '2026-11-26T12:00:00Z',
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
        assert.equal(metaContent(firstBytes.toString('utf8'), 'og:title'), 'Splitters stay aligned when resized.');

        // Four more merges arrive before Run 2, advancing clara from Contributor (1) to Returning Contributor (5)
        const moreMerges = [
            {repo: 'neo', number: 302, mergedAt: '2026-11-29T10:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T09:50:00Z', user: WRITER_3, body: 'In plain words: Second change.'}]},
            {repo: 'neo', number: 303, mergedAt: '2026-11-29T11:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T10:50:00Z', user: WRITER_3, body: 'In plain words: Third change.'}]},
            {repo: 'neo', number: 304, mergedAt: '2026-11-29T12:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T11:50:00Z', user: WRITER_3, body: 'In plain words: Fourth change.'}]},
            {repo: 'neo', number: 305, mergedAt: '2026-11-29T13:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-29T12:50:00Z', user: WRITER_3, body: 'In plain words: Fifth change reaches returning rung.'}]}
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

test('AC-5: ignores non-writers, refuses explicit and plain addresses, preserves Neo.mjs, escapes/caps sentences, and falls back to neutral title', async () => {
    // Unit checks on containsAddress, sanitizeSentence & extractPlainWords
    for (const bad of [
        'See https://example.com for details',
        'Check www.example.com/page',
        'Email mailto:test@example.com',
        '@import url(foo)',
        'Read example.org/news for details',
        'Contact info@example.org for details',
        'Visit example.org today',
        'Open //example.org/news',
        'See example.org#notes',
        'Try 192.168.1.10/status'
    ]) {
        assert.equal(containsAddress(bad), true, `expected address refusal for: ${bad}`);
        assert.equal(sanitizeSentence(bad), null, `expected sanitizeSentence refusal for: ${bad}`);
    }

    assert.equal(sanitizeSentence('line1\nline2'), null);
    assert.equal(sanitizeSentence('[placeholder]'), null);

    for (const good of [
        'Neo.mjs grids scroll smoothly in v14.2.',
        'Neo.core.Base and Neo.app.Application keep config reactivity intact.',
        'Node.js checks index.html and style.css without regressions.'
    ]) {
        assert.equal(containsAddress(good), false, `expected non-address for: ${good}`);
        assert.equal(sanitizeSentence(good), good);
    }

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
                                {state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_4, body: 'In plain words: Earlier summary.'}
                            ],
                            comments: [
                                {created_at: '2026-11-26T10:30:00Z', user: WRITER_2, body: 'In plain words: Neo.mjs tables preserve <slot> & "quotes" cleanly.'},
                                {created_at: '2026-11-26T11:00:00Z', user: {id: 50001, login: 'outsider', type: 'User'}, body: 'In plain words: Unauthorized override.'}
                            ]
                        },
                        // 402: only a non-writer wrote a line -> neutral title
                        {
                            repo    : 'neo',
                            number  : 402,
                            mergedAt: '2026-11-26T11:00:00Z',
                            comments: [
                                {created_at: '2026-11-26T11:05:00Z', user: {id: 902, login: 'diana', type: 'User'}, body: 'In plain words: Self summary.'}
                            ]
                        },
                        // 403: writer included explicit scheme URL -> refused, neutral title
                        {
                            repo    : 'neo',
                            number  : 403,
                            mergedAt: '2026-11-26T12:00:00Z',
                            reviews : [
                                {state: 'APPROVED', submitted_at: '2026-11-26T11:55:00Z', user: WRITER_4, body: 'In plain words: Read https://example.com/demo for details.'}
                            ]
                        },
                        // 404: no line at all -> neutral title
                        {
                            repo    : 'neo',
                            number  : 404,
                            mergedAt: '2026-11-26T13:00:00Z',
                            title   : 'fix(core): raw commit title'
                        },
                        // 405: plain domain/path address -> refused in heading and social title
                        {
                            repo    : 'neo',
                            number  : 405,
                            mergedAt: '2026-11-26T13:10:00Z',
                            reviews : [
                                {state: 'APPROVED', submitted_at: '2026-11-26T13:05:00Z', user: WRITER_4, body: 'In plain words: See example.org/news for release notes.'}
                            ]
                        },
                        // 406: plain email address -> refused in heading and social title
                        {
                            repo    : 'neo',
                            number  : 406,
                            mergedAt: '2026-11-26T13:20:00Z',
                            reviews : [
                                {state: 'APPROVED', submitted_at: '2026-11-26T13:15:00Z', user: WRITER_4, body: 'In plain words: Write to info@example.org with feedback.'}
                            ]
                        }
                    ]
                }
            ]
        };

        const result = await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const html401 = fs.readFileSync(path.join(out, 'diana-902/neo-401/index.html'), 'utf8'),
              html402 = fs.readFileSync(path.join(out, 'diana-902/neo-402/index.html'), 'utf8'),
              html403 = fs.readFileSync(path.join(out, 'diana-902/neo-403/index.html'), 'utf8'),
              html404 = fs.readFileSync(path.join(out, 'diana-902/neo-404/index.html'), 'utf8'),
              html405 = fs.readFileSync(path.join(out, 'diana-902/neo-405/index.html'), 'utf8'),
              html406 = fs.readFileSync(path.join(out, 'diana-902/neo-406/index.html'), 'utf8');

        assert.equal(headingText(html401), 'Neo.mjs tables preserve &#60;slot&#62; &#38; &#34;quotes&#34; cleanly.');
        assert.equal(metaContent(html401, 'og:title'), 'Neo.mjs tables preserve &#60;slot&#62; &#38; &#34;quotes&#34; cleanly.');
        assert.ok(!html401.includes('Unauthorized override'));
        assert.equal(metaContent(html402, 'og:title'), neutralMergeTitle('neo', 402));
        assert.equal(metaContent(html403, 'og:title'), neutralMergeTitle('neo', 403));
        assert.ok(result.warnings.some(line => line.includes('neo#403')));
        assert.equal(metaContent(html404, 'og:title'), neutralMergeTitle('neo', 404));
        assert.ok(!html404.includes('raw commit title'));
        assert.equal(headingText(html405), neutralMergeTitle('neo', 405));
        assert.equal(metaContent(html405, 'og:title'), neutralMergeTitle('neo', 405));
        assert.ok(result.warnings.some(line => line.includes('neo#405')));
        assert.equal(headingText(html406), neutralMergeTitle('neo', 406));
        assert.equal(metaContent(html406, 'og:title'), neutralMergeTitle('neo', 406));
        assert.ok(result.warnings.some(line => line.includes('neo#406')));

        // assertMergePage also blocks plain addresses if injected into <title>, og:title or <h1>
        assert.throws(() => assertMergePage(html401.replace(headingText(html401), 'See example.org/news')), /invalid title|invalid heading|invalid og:title/);
        assert.throws(() => assertMergePage(html401.replace(`<h1>${headingText(html401)}</h1>`, '<h1>Contact info@example.org</h1>')), /invalid heading/);
    });
});

test('AC-6: checks expiry before reading thread; zero out-of-window calls at exact expiry, late correction, first sight after expiry, normal and --full runs', async () => {
    await withTempDir(async base => {
        const mergedAt = '2026-11-26T10:00:00Z',
              expiryAt = new Date(Date.parse(mergedAt) + SENTENCE_WINDOW_MS).toISOString();

        const account = {
            id    : 903,
            login : 'elena',
            merges: [
                {
                    repo   : 'neo',
                    number : 501,
                    mergedAt,
                    reviews: [
                        {state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Initial sentence.'}
                    ]
                }
            ]
        };

        // Run 1: strictly inside 24h window -> 1 thread request, row stays unsealed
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

        // Run 2: maintainer updates sentence inside window; second in-window run observes it
        const revisedAccount = {
            ...account,
            merges: [
                {
                    ...account.merges[0],
                    comments: [
                        {created_at: '2026-11-26T18:00:00Z', user: WRITER_1, body: 'In plain words: Revised sentence inside window.'}
                    ]
                }
            ]
        };

        const source2 = fixtureSource([revisedAccount], {writers: ['neo-opus-grace']}),
              run2    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r2'),
                  source : source2,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-27T08:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : run1.ledger,
                      accounts       : [revisedAccount]
                  }
              });

        assert.equal(source2.stats.threadRequests, 1);
        assert.equal(run2.ledger.accounts[0].merges[0].sealed, false);
        assert.equal(run2.ledger.accounts[0].merges[0].sentence, 'Revised sentence inside window.');

        // Run 3: a late correction arrives on day 2; run at EXACT expiry makes ZERO thread reads and seals the last observed sentence
        const lateAccount = {
            ...account,
            merges: [
                {
                    ...revisedAccount.merges[0],
                    comments: [
                        ...revisedAccount.merges[0].comments,
                        {created_at: '2026-11-27T11:00:00Z', user: WRITER_1, body: 'In plain words: Late day-two override.'}
                    ]
                }
            ]
        };

        const source3 = fixtureSource([lateAccount], {writers: ['neo-opus-grace']}),
              run3    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r3'),
                  source : source3,
                  warn   : () => {},
                  fixture: {
                      now            : expiryAt,
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : run2.ledger,
                      accounts       : [lateAccount]
                  }
              });

        assert.equal(source3.stats.threadRequests, 0, 'exact expiry must make zero thread requests');
        assert.equal(run3.ledger.accounts[0].merges[0].sealed, true);
        assert.equal(run3.ledger.accounts[0].merges[0].sentence, 'Revised sentence inside window.');

        // Run 4 (normal) and Run 5 (--full) after seal make zero thread requests
        const source4 = fixtureSource([lateAccount], {writers: ['neo-opus-grace']});

        await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : path.join(base, 'r4'),
            source : source4,
            warn   : () => {},
            fixture: {
                now            : '2026-11-28T10:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                ledger         : run3.ledger,
                accounts       : [lateAccount]
            }
        });

        assert.equal(source4.stats.threadRequests, 0, 'normal run after seal must make zero thread requests');

        const source5 = fixtureSource([lateAccount], {writers: ['neo-opus-grace']}),
              run5    = await run({
                  dry    : true,
                  full   : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : path.join(base, 'r5'),
                  source : source5,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-30T10:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : run3.ledger,
                      accounts       : [lateAccount]
                  }
              });

        assert.equal(source5.stats.threadRequests, 0, '--full run must make zero thread requests for a sealed row');
        assert.equal(run5.ledger.accounts[0].merges[0].sentence, 'Revised sentence inside window.');

        // First sight after expiry: zero thread requests, immediately sealed with neutral fallback
        const source6 = fixtureSource([lateAccount], {writers: ['neo-opus-grace']}),
              out6    = path.join(base, 'r6'),
              run6    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : out6,
                  source : source6,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-28T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      ledger         : {cursor: null, accounts: []},
                      accounts       : [lateAccount]
                  }
              });

        const html6 = fs.readFileSync(path.join(out6, 'elena-903/neo-501/index.html'), 'utf8');

        assert.equal(source6.stats.threadRequests, 0, 'first sight after expiry must make zero thread requests');
        assert.equal(run6.ledger.accounts[0].merges[0].sealed, true);
        assert.equal(run6.ledger.accounts[0].merges[0].sentence, null);
        assert.equal(metaContent(html6, 'og:title'), neutralMergeTitle('neo', 501));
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
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:55:00Z', user: WRITER_1, body: 'In plain words: Toolbars keep focus order on resize.'}]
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

test('#80 AC-2: team-only fixture leaves the stored cursor unchanged', async () => {
    const fixtureFile = path.join(ROOT, 'badges/fixture-team-only.json'),
          fixture     = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));

    await withTempDir(async out => {
        const stdout = execFileSync(process.execPath, [
            path.join(ROOT, 'badges/generate.mjs'), '--neo', NEO_ROOT, '--dry', '--fixture', fixtureFile, '--out', out
        ], {encoding: 'utf8'});

        assert.match(stdout, /0 merge pages/);

        const written = JSON.parse(fs.readFileSync(path.join(out, 'ledger.json'), 'utf8'));

        assert.equal(written.cursor, fixture.ledger.cursor);
        assert.deepEqual(written.accounts, fixture.ledger.accounts);
        assert.ok(!fs.existsSync(path.join(out, 'fixture-team-writer-990000102')));
    });
});

test('#80 AC-1: a run whose window holds only a team account merge writes a byte-identical ledger', async () => {
    const raw      = fs.readFileSync(path.join(ROOT, 'badges/ledger.json'), 'utf8').replace(/\r\n/g, '\n'),
          stored   = JSON.parse(raw),
          cursorMs = Date.parse(stored.cursor),
          mergeAt  = `${new Date(cursorMs + 5 * 60 * 1000).toISOString().slice(0, 19)}Z`,
          now      = `${new Date(cursorMs + 10 * 60 * 1000).toISOString().slice(0, 19)}Z`;

    await withTempDir(async out => {
        const result = await run({
            dry     : true,
            fixture : {
                now            : now,
                badgesSince    : '2019-11-01T00:00:00Z',
                mergePagesSince: null,
                optout         : [],
                ledger         : stored,
                accounts       : [
                    {id: 990000103, login: 'fixture-team-only', writer: true, merges: {count: 1, first: mergeAt, last: mergeAt}}
                ]
            },
            log  : () => {},
            neo  : NEO_ROOT,
            out,
            warn : () => {}
        });

        assert.equal(result.ledger.cursor, stored.cursor);
        assert.equal(fs.readFileSync(path.join(out, 'ledger.json'), 'utf8'), raw);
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
                    reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Should not be read.'}]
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

test('RA-1: githubSource requires PR-repository write proof (never substitutes Pages on 403) and excludes PR author by stable id even when now a writer', async () => {
    // 1. Production githubSource: target-repo 403 must NOT fall back to neomjs/pages write grant. A comment with no
    // review to vouch for its author still takes the permission read
    const calls403 = [],
          warns403 = [];

    const source403 = githubSource('test-token', {
        warn : text => warns403.push(text),
        fetch: async url => {
            const pathname = new URL(url).pathname;

            calls403.push(pathname);

            if (pathname === '/graphql') {
                return reviewPage([])
            }

            if (pathname === '/repos/neomjs/neo/issues/801/comments') {
                return jsonResponse(200, [{created_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Should not publish on 403.'}])
            }

            if (pathname === '/repos/neomjs/neo/collaborators/neo-opus-grace/permission') {
                return jsonResponse(403, {message: 'Must have push access to view repository collaborators.'})
            }

            if (pathname === '/repos/neomjs/pages/collaborators/neo-opus-grace/permission') {
                return jsonResponse(200, {permission: 'write'})
            }

            throw new Error(`Unexpected URL: ${pathname}`)
        }
    });

    const sentence403 = await resolveThreadSentence({authorId: 906, number: 801, repo: 'neo', source: source403, warn: text => warns403.push(text)});

    assert.equal(sentence403, null);
    assert.ok(calls403.includes('/repos/neomjs/neo/collaborators/neo-opus-grace/permission'));
    assert.ok(!calls403.some(pathname => pathname.startsWith('/repos/neomjs/pages/')), `must not query Pages permissions on target-repo 403: ${calls403.join(', ')}`);
    assert.ok(warns403.some(line => line.includes('neomjs/neo') && line.includes('403')));

    // Team check (no repo argument) still throws on 403 so a team member is never written as outside
    const teamSource403 = githubSource('test-token', {
        fetch: async () => jsonResponse(403, {message: 'Forbidden'})
    });

    await assert.rejects(() => teamSource403.canWrite('neo-opus-grace'), error => error.status === 403);

    // 2. Production githubSource positive control + author exclusion by stable account id even when author gained write access and renamed
    const sourceOk = githubSource('test-token', {
        fetch: async url => {
            const pathname = new URL(url).pathname;

            if (pathname === '/graphql') {
                return reviewPage([
                    reviewNode(WRITER_1, 'In plain words: Independent writer sentence wins.', true),
                    reviewNode({id: 906, login: 'author-now-writer', type: 'User'}, 'In plain words: Author review attempt.', true)
                ])
            }

            if (pathname === '/repos/neomjs/neo/issues/802/comments') {
                return jsonResponse(200, [
                    // Same stable account id (906) as PR author, renamed login, now holds write access on neomjs/neo
                    {created_at: '2026-11-26T10:05:00Z', user: {id: 906, login: 'author-now-writer', type: 'User'}, body: 'In plain words: Author hijack attempt.'},
                    // Missing numeric user.id must also be refused fail-closed
                    {created_at: '2026-11-26T10:10:00Z', user: {login: 'neo-opus-grace', type: 'User'}, body: 'In plain words: Missing id attempt.'}
                ])
            }

            if (pathname === '/repos/neomjs/neo/collaborators/neo-opus-grace/permission' ||
                pathname === '/repos/neomjs/neo/collaborators/author-now-writer/permission') {
                return jsonResponse(200, {permission: 'write'})
            }

            throw new Error(`Unexpected URL: ${pathname}`)
        }
    });

    const sentenceOk = await resolveThreadSentence({authorId: 906, number: 802, repo: 'neo', source: sourceOk, warn: () => {}});

    assert.equal(sentenceOk, 'Independent writer sentence wins.');

    // End-to-end run: author who gained write access on target repo cannot replace reviewer sentence
    await withTempDir(async out => {
        const fixture = {
            now            : '2026-11-26T12:00:00Z',
            badgesSince    : '2026-11-01T00:00:00Z',
            mergePagesSince: '2026-11-25T00:00:00Z',
            optout         : [],
            writersByRepo  : {neo: ['author-now-writer', 'neo-opus-grace'], pages: ['neo-opus-grace']},
            ledger         : {cursor: null, accounts: []},
            accounts       : [
                {
                    id    : 906,
                    login : 'original-author',
                    merges: [
                        {
                            repo    : 'neo',
                            number  : 803,
                            mergedAt: '2026-11-26T10:00:00Z',
                            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Verified reviewer summary.'}],
                            comments: [{created_at: '2026-11-26T10:30:00Z', user: {id: 906, login: 'author-now-writer', type: 'User'}, body: 'In plain words: Author replacement.'}]
                        }
                    ]
                }
            ]
        };

        await run({dry: true, fixture, log: () => {}, neo: NEO_ROOT, out, warn: () => {}});

        const html = fs.readFileSync(path.join(out, 'original-author-906/neo-803/index.html'), 'utf8');

        assert.equal(metaContent(html, 'og:title'), 'Verified reviewer summary.');
        assert.ok(!html.includes('Author replacement'));
    });
});

test('RA-3: mergePagesSince=null and a later cutover suppress thread reads and merge pages for retained rows while retaining account records', async () => {
    await withTempDir(async base => {
        const mergeOld = {
            repo    : 'neo',
            number  : 901,
            mergedAt: '2026-11-26T10:00:00Z',
            reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Sealed earlier merge.'}]
        };

        const mergeNew = {
            repo    : 'neo',
            number  : 902,
            mergedAt: '2026-11-28T10:00:00Z',
            reviews : [{state: 'APPROVED', submitted_at: '2026-11-28T09:50:00Z', user: WRITER_1, body: 'In plain words: Open newer merge.'}]
        };

        const account = {id: 907, login: 'fiona', merges: [mergeOld, mergeNew]};

        // Seeded ledger has one sealed row (Nov 26) and one open unsealed row (Nov 28)
        const seededLedger = {
            cursor  : '2026-11-28T10:00:00Z',
            accounts: [
                {
                    id        : 907,
                    logins    : ['fiona'],
                    count     : 2,
                    firstMerge: '2026-11-26T10:00:00Z',
                    merges    : [
                        {repo: 'neo', number: 901, mergedAt: '2026-11-26T10:00:00Z', rung: 'contributor', sentence: 'Sealed earlier merge.', sealed: true},
                        {repo: 'neo', number: 902, mergedAt: '2026-11-28T10:00:00Z', rung: 'contributor', sentence: null, sealed: false}
                    ]
                }
            ]
        };

        // 1. mergePagesSince: null -> zero thread reads, zero merge pages, account record retained
        const outNull    = path.join(base, 'null'),
              sourceNull = fixtureSource([account], {writers: ['neo-opus-grace']}),
              resNull    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : outNull,
                  source : sourceNull,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-28T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: null,
                      optout         : [],
                      ledger         : seededLedger,
                      accounts       : [account]
                  }
              });

        assert.equal(sourceNull.stats.threadRequests, 0, 'null cutover must make zero thread requests on retained open rows');
        assert.equal(resNull.mergePages, 0, 'null cutover must emit zero merge pages for retained rows');
        assert.ok(fs.existsSync(path.join(outNull, 'fiona-907/index.html')), 'account record must be retained');
        assert.ok(!fs.existsSync(path.join(outNull, 'fiona-907/neo-901')));
        assert.ok(!fs.existsSync(path.join(outNull, 'fiona-907/neo-902')));

        // 2. Later cutover (Nov 27): Nov 26 sealed row produces no page; Nov 28 open row still renders; account record retained
        const outLater    = path.join(base, 'later'),
              sourceLater = fixtureSource([account], {writers: ['neo-opus-grace']}),
              resLater    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : outLater,
                  source : sourceLater,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-28T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-27T00:00:00Z',
                      optout         : [],
                      ledger         : seededLedger,
                      accounts       : [account]
                  }
              });

        assert.equal(sourceLater.stats.threadRequests, 1);
        assert.equal(resLater.mergePages, 1);
        assert.ok(fs.existsSync(path.join(outLater, 'fiona-907/index.html')));
        assert.ok(!fs.existsSync(path.join(outLater, 'fiona-907/neo-901')), 'now-ineligible sealed row must not emit a page');
        assert.ok(fs.existsSync(path.join(outLater, 'fiona-907/neo-902/index.html')));

        // 3. Cutover after BOTH rows (Nov 29): zero thread reads and zero merge pages even for unsealed retained row
        const outAfterAll    = path.join(base, 'after-all'),
              sourceAfterAll = fixtureSource([account], {writers: ['neo-opus-grace']}),
              resAfterAll    = await run({
                  dry    : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : outAfterAll,
                  source : sourceAfterAll,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-28T12:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-29T00:00:00Z',
                      optout         : [],
                      ledger         : seededLedger,
                      accounts       : [account]
                  }
              });

        assert.equal(sourceAfterAll.stats.threadRequests, 0);
        assert.equal(resAfterAll.mergePages, 0);
        assert.ok(fs.existsSync(path.join(outAfterAll, 'fiona-907/index.html')));
    });
});

test('RA-4: incomplete search omitting an earlier merge reconciles known rows or defers uncertain attribution so the 5th merge gets Returning Contributor', async () => {
    await withTempDir(async base => {
        const merges = [
            {repo: 'neo', number: 1001, mergedAt: '2026-11-26T10:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_3, body: 'In plain words: First merge.'}]},
            {repo: 'neo', number: 1002, mergedAt: '2026-11-26T11:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T10:50:00Z', user: WRITER_3, body: 'In plain words: Second merge.'}]},
            {repo: 'neo', number: 1003, mergedAt: '2026-11-26T12:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T11:50:00Z', user: WRITER_3, body: 'In plain words: Third merge.'}]},
            {repo: 'neo', number: 1004, mergedAt: '2026-11-26T13:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T12:50:00Z', user: WRITER_3, body: 'In plain words: Fourth merge.'}]},
            {repo: 'neo', number: 1005, mergedAt: '2026-11-27T14:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-27T13:50:00Z', user: WRITER_3, body: 'In plain words: Fifth merge crosses Returning Contributor.'}]}
        ];

        // Case A: four post-cutover merges, then search omits #1001 while adding #1005, then restores all five
        const out1 = path.join(base, 'a1'),
              out2 = path.join(base, 'a2'),
              out3 = path.join(base, 'a3');

        const run1 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out1,
            warn   : () => {},
            fixture: {
                now            : '2026-11-26T14:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : {cursor: null, accounts: []},
                accounts       : [{id: 908, login: 'gus', merges: merges.slice(0, 4)}]
            }
        });

        const earlierBytes1 = merges.slice(0, 4).map(m => fs.readFileSync(path.join(out1, `gus-908/neo-${m.number}/index.html`)));

        assert.equal(run1.ledger.accounts[0].count, 4);
        assert.equal(run1.ledger.accounts[0].merges.length, 4);

        const run2 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out2,
            warn   : () => {},
            fixture: {
                now            : '2026-11-27T15:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : run1.ledger,
                accounts       : [{id: 908, login: 'gus', merges: merges.slice(1, 5)}]
            }
        });

        assert.equal(run2.ledger.accounts[0].count, 5);
        assert.equal(run2.ledger.accounts[0].merges.length, 5);
        assert.equal(run2.ledger.accounts[0].merges.find(m => m.number === 1005).rung, 'returning');
        assert.ok(run2.warnings.some(line => line.includes('omitted 1 recorded merge')));

        const run3 = await run({
            dry    : true,
            full   : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : out3,
            warn   : () => {},
            fixture: {
                now            : '2026-11-28T15:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : run2.ledger,
                accounts       : [{id: 908, login: 'gus', merges}]
            }
        });

        const htmlFifth     = fs.readFileSync(path.join(out3, 'gus-908/neo-1005/index.html'), 'utf8'),
              earlierBytes3 = merges.slice(0, 4).map(m => fs.readFileSync(path.join(out3, `gus-908/neo-${m.number}/index.html`)));

        assert.equal(run3.ledger.accounts[0].count, 5);
        assert.equal(run3.ledger.accounts[0].merges.find(m => m.number === 1005).rung, 'returning');
        assert.equal(metaContent(htmlFifth, 'og:image'), 'https://neomjs.com/badges/share-returning.png');
        assert.match(metaContent(htmlFifth, 'og:description'), /Returning Contributor/);

        for (let index = 0; index < 4; index++) {
            assert.equal(Buffer.compare(earlierBytes1[index], earlierBytes3[index]), 0, `earlier page #${1001 + index} must stay unchanged`);
        }

        // Case B: four pre-cutover merges, search drops an unrecorded pre-cutover merge while adding post-cutover #1005 -> defers attribution until recount
        const preMerges = [
            {repo: 'neo', number: 2001, mergedAt: '2026-11-10T10:00:00Z'},
            {repo: 'neo', number: 2002, mergedAt: '2026-11-12T10:00:00Z'},
            {repo: 'neo', number: 2003, mergedAt: '2026-11-14T10:00:00Z'},
            {repo: 'neo', number: 2004, mergedAt: '2026-11-16T10:00:00Z'},
            {repo: 'neo', number: 2005, mergedAt: '2026-11-26T10:00:00Z', reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_3, body: 'In plain words: Fifth merge after pre-cutover history.'}]}
        ];

        const b1 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : path.join(base, 'b1'),
            warn   : () => {},
            fixture: {
                now            : '2026-11-20T12:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : {cursor: null, accounts: []},
                accounts       : [{id: 909, login: 'hana', merges: preMerges.slice(0, 4)}]
            }
        });

        // Omit interior pre-cutover merge #2002 while adding post-cutover #2005
        const b2 = await run({
            dry    : true,
            log    : () => {},
            neo    : NEO_ROOT,
            out    : path.join(base, 'b2'),
            warn   : () => {},
            fixture: {
                now            : '2026-11-26T12:00:00Z',
                badgesSince    : '2026-11-01T00:00:00Z',
                mergePagesSince: '2026-11-25T00:00:00Z',
                optout         : [],
                writers        : ['neo-gpt-euclid'],
                ledger         : b1.ledger,
                accounts       : [{id: 909, login: 'hana', merges: [preMerges[0], preMerges[2], preMerges[3], preMerges[4]]}]
            }
        });

        assert.equal(b2.ledger.accounts[0].merges, undefined, 'uncertain first attribution must be deferred rather than sealing Contributor');
        assert.ok(b2.warnings.some(line => line.includes('deferred 1 new merge page')));

        const outB3 = path.join(base, 'b3'),
              b3    = await run({
                  dry    : true,
                  full   : true,
                  log    : () => {},
                  neo    : NEO_ROOT,
                  out    : outB3,
                  warn   : () => {},
                  fixture: {
                      now            : '2026-11-26T13:00:00Z',
                      badgesSince    : '2026-11-01T00:00:00Z',
                      mergePagesSince: '2026-11-25T00:00:00Z',
                      optout         : [],
                      writers        : ['neo-gpt-euclid'],
                      ledger         : b2.ledger,
                      accounts       : [{id: 909, login: 'hana', merges: preMerges}]
                  }
              });

        const htmlB3 = fs.readFileSync(path.join(outB3, 'hana-909/neo-2005/index.html'), 'utf8');

        assert.equal(b3.ledger.accounts[0].count, 5);
        assert.equal(b3.ledger.accounts[0].merges[0].rung, 'returning');
        assert.equal(metaContent(htmlB3, 'og:image'), 'https://neomjs.com/badges/share-returning.png');
    });
});

test('#294 AC-2: a review states whether its author can push, so neither answer costs a permission request', async () => {
    await withTempDir(async out => {
        const merge   = (number, user, canPush, text) => ({
                  repo    : 'neo',
                  number,
                  mergedAt: '2026-11-26T10:00:00Z',
                  reviews : [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user, canPush, body: `In plain words: ${text}`}]
              }),
              account = {id: 910, login: 'ivy', merges: [merge(1, WRITER_1, true, 'The flag alone proves access.'), merge(2, WRITER_2, false, 'A reviewer who cannot push.')]},
              // The writer list says the opposite of both flags, so only the flags explain the pages
              source  = fixtureSource([account], {writers: ['neo-gpt-emmy']});

        await run({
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
                optout         : [],
                ledger         : {cursor: null, accounts: []},
                accounts       : [account]
            }
        });

        assert.equal(headingText(fs.readFileSync(path.join(out, 'ivy-910/neo-1/index.html'), 'utf8')), 'The flag alone proves access.');
        assert.equal(headingText(fs.readFileSync(path.join(out, 'ivy-910/neo-2/index.html'), 'utf8')), neutralMergeTitle('neo', 2));
        assert.equal(source.stats.permissionRequests, 0);
    });

    // A source that states no flag is asked for the permission
    let asked = 0;

    const unflagged = {
        canWrite: async () => { asked++; return true },
        thread  : async () => ({reviews: [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, body: 'In plain words: Asked for.'}]})
    };

    assert.equal(await resolveThreadSentence({authorId: 910, number: 3, repo: 'neo', source: unflagged}), 'Asked for.');
    assert.equal(asked, 1);
});

test('#294 AC-3: a comment counts on its author\'s flagged review alone; a 403 refuses any other account\'s line', async () => {
    const calls    = [],
          warns    = [],
          comments = {
              804: [{created_at: '2026-11-26T10:00:00Z', user: WRITER_1, body: 'In plain words: The later comment wins.'}],
              805: [{created_at: '2026-11-26T10:00:00Z', user: WRITER_2, body: 'In plain words: Not provably a writer.'}]
          },
          source = githubSource('test-token', {
              warn : text => warns.push(text),
              fetch: async url => {
                  const pathname = new URL(url).pathname,
                        number   = pathname.match(/^\/repos\/neomjs\/neo\/issues\/(\d+)\/comments$/)?.[1];

                  calls.push(pathname);

                  if (pathname === '/graphql') {
                      return reviewPage([reviewNode(WRITER_1, 'In plain words: From the review.', true)])
                  }

                  if (number) {
                      return jsonResponse(200, comments[number])
                  }

                  if (pathname === '/repos/neomjs/neo/collaborators/neo-gpt-emmy/permission') {
                      return jsonResponse(403, {message: 'Must have push access to view repository collaborators.'})
                  }

                  if (pathname === '/repos/neomjs/pages/collaborators/neo-gpt-emmy/permission') {
                      return jsonResponse(200, {permission: 'write'})
                  }

                  throw new Error(`Unexpected URL: ${pathname}`)
              }
          });

    assert.equal(await resolveThreadSentence({authorId: 911, number: 804, repo: 'neo', source}), 'The later comment wins.');
    assert.ok(!calls.some(pathname => pathname.includes('/collaborators/')), `expected no permission request: ${calls.join(', ')}`);

    // The other account's later line is refused, which leaves the reviewer's own
    assert.equal(await resolveThreadSentence({authorId: 911, number: 805, repo: 'neo', source}), 'From the review.');
    assert.ok(calls.includes('/repos/neomjs/neo/collaborators/neo-gpt-emmy/permission'));
    assert.ok(!calls.some(pathname => pathname.startsWith('/repos/neomjs/pages/')), `must not query Pages permissions on target-repo 403: ${calls.join(', ')}`);
    assert.ok(warns.some(line => line.includes('neomjs/neo') && line.includes('403')));
});

test('#294 AC-4: the pull request author stays excluded by numeric id although the author can push', async () => {
    const author = {id: 912, login: 'author', type: 'User'},
          source = {
              canWrite: async () => true,
              thread  : async () => ({
                  reviews : [
                      {state: 'APPROVED',  submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, canPush: true, body: 'In plain words: Independent line.'},
                      {state: 'COMMENTED', submitted_at: '2026-11-26T10:00:00Z', user: author,   canPush: true, body: 'In plain words: Author review.'}
                  ],
                  comments: [{created_at: '2026-11-26T10:05:00Z', user: author, body: 'In plain words: Author comment.'}]
              })
          };

    assert.equal(await resolveThreadSentence({authorId: 912, number: 1, repo: 'neo', source}), 'Independent line.');
});

test('#294 AC-5: the repair reads each sealed row without a sentence once, and never a row that has one', async () => {
    await withTempDir(async base => {
        const line    = text => [{state: 'APPROVED', submitted_at: '2026-11-26T09:50:00Z', user: WRITER_1, canPush: true, body: `In plain words: ${text}`}],
              merge   = (number, reviews) => ({repo: 'neo', number, mergedAt: '2026-11-26T10:00:00Z', reviews}),
              row     = (number, sentence, sealed) => ({repo: 'neo', number, mergedAt: '2026-11-26T10:00:00Z', rung: 'contributor', sentence, sealed}),
              account = {
                  id    : 913,
                  login : 'jade',
                  merges: [merge(1, line('Found by the repair.')), merge(2, line('Must not be read.')), merge(3), merge(4, line('Expired before its first read.'))]
              },
              ledger  = {
                  cursor        : '2026-11-26T10:00:00Z',
                  sentenceRepair: null,
                  accounts      : [{
                      id        : 913,
                      logins    : ['jade'],
                      count     : 4,
                      firstMerge: '2026-11-26T10:00:00Z',
                      merges    : [row(1, null, true), row(2, 'Kept as issued.', true), row(3, null, true), row(4, null, false)]
                  }]
              },
              pass    = async (stored, now, out, mergePagesSince = '2026-11-25T00:00:00Z') => {
                  const source = fixtureSource([account]),
                        thread = source.thread,
                        reads  = [],
                        lines  = [];

                  source.thread = (repo, number) => { reads.push(number); return thread(repo, number) };

                  const result = await run({
                      dry    : true,
                      log    : text => lines.push(text),
                      neo    : NEO_ROOT,
                      out    : path.join(base, out),
                      source,
                      warn   : () => {},
                      fixture: {now, badgesSince: '2026-11-01T00:00:00Z', mergePagesSince, optout: [], ledger: stored, accounts: [account]}
                  });

                  return {ledger: result.ledger, lines, reads, rows: result.ledger.accounts[0].merges}
              };

        // With merge pages off nothing is read, so the repair is still owed
        const off = await pass(ledger, '2026-11-30T12:00:00Z', 'off', null);

        assert.deepEqual(off.reads, []);
        assert.equal(off.ledger.sentenceRepair, undefined);

        const first = await pass(ledger, '2026-11-30T12:00:00Z', 'r1');

        assert.deepEqual(first.reads, [1, 3, 4]);
        assert.deepEqual(first.rows.map(entry => entry.sentence), ['Found by the repair.', 'Kept as issued.', null, 'Expired before its first read.']);
        assert.ok(first.rows.every(entry => entry.sealed));
        assert.equal(first.ledger.sentenceRepair, '2026-11-30T12:00:00Z');
        assert.equal(first.ledger.digest, seal(shape(first.ledger)));
        assert.equal(headingText(fs.readFileSync(path.join(base, 'r1/jade-913/neo-1/index.html'), 'utf8')), 'Found by the repair.');
        assert.ok(first.lines.includes('Merge neo#1: Found by the repair.'));
        assert.ok(first.lines.includes('Merge neo#4: Expired before its first read.'));
        assert.match(first.lines.at(-1), /, 3 of 4 merge rows carry a sentence/);

        const second = await pass(first.ledger, '2026-11-30T13:00:00Z', 'r2');

        assert.deepEqual(second.reads, []);
        assert.deepEqual(second.rows, first.rows);
        assert.equal(second.ledger.sentenceRepair, '2026-11-30T12:00:00Z');
    });
});

test('githubSource maps a two-page GraphQL review list and ends the run on an incomplete answer', async () => {
    const requests = [],
          bot      = {id: 49699333, login: 'dependabot', type: 'Bot'},
          review   = (user, body, canPush) => ({state: 'APPROVED', body, submitted_at: '2026-11-26T09:50:00Z', created_at: '2026-11-26T09:45:00Z', user, canPush}),
          source   = githubSource('test-token', {
              fetch: async (url, options) => {
                  if (new URL(url).pathname !== '/graphql') {
                      return jsonResponse(200, [])
                  }

                  const {variables} = JSON.parse(options.body);

                  requests.push([options.method, variables]);

                  return variables.cursor === null
                      ? reviewPage([reviewNode(WRITER_1, 'First.', true), reviewNode(null, 'Deleted account.', false)], {endCursor: 'page-2', hasNextPage: true})
                      : reviewPage([reviewNode(bot, 'Second page.', false)])
              }
          });

    assert.deepEqual(await source.thread('neo', 806), {
        comments: [],
        reviews : [review(WRITER_1, 'First.', true), review(null, 'Deleted account.', false), review(bot, 'Second page.', false)]
    });
    assert.deepEqual(requests, [
        ['POST', {cursor: null,     name: 'neo', number: 806, owner: 'neomjs'}],
        ['POST', {cursor: 'page-2', name: 'neo', number: 806, owner: 'neomjs'}]
    ]);

    for (const answer of [
        {data: {repository: {pullRequest: {reviews: {pageInfo: {hasNextPage: false}, nodes: []}}}}, errors: [{message: 'Resource not accessible by integration'}]},
        {data: {repository: {pullRequest: null}}},
        {data: null}
    ]) {
        const failing = githubSource('test-token', {fetch: async () => jsonResponse(200, answer)});

        await assert.rejects(() => failing.thread('neo', 806), /nothing is written/);
    }

    await assert.rejects(() => githubSource(null, {fetch: async () => jsonResponse(401, {})}).thread('neo', 806), error => error.status === 401);

    // A pull request or repository that no longer answers reads as an empty thread, as a 404 does for the comments
    for (const answer of [
        {data: {repository: {pullRequest: null}}, errors: [{type: 'NOT_FOUND', path: ['repository', 'pullRequest']}]},
        {data: {repository: null}, errors: [{type: 'NOT_FOUND', path: ['repository']}]}
    ]) {
        const gone = githubSource('test-token', {
            fetch: async url => new URL(url).pathname === '/graphql' ? jsonResponse(200, answer) : jsonResponse(404, {})
        });

        assert.deepEqual(await gone.thread('neo', 806), {comments: [], reviews: []})
    }
});
