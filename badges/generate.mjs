/**
 * @summary Writes one folder per outside contributor, badges/<login>-<id>/, and one page per eligible merged pull
 * request, badges/<login>-<id>/<repository>-<number>/index.html, from GitHub's public merge record.
 *
 * A folder holds the account's record (index.html), its badge in three forms, and one page per outside merge after
 * MERGE_PAGES_SINCE. The address names the account by GitHub's numeric id, so a badge cannot be shown at a rung its
 * account does not hold, and a freed login cannot inherit one. The rungs, the outside test, the folder names, the
 * pasted line and the launch times (BADGES_SINCE, MERGE_PAGES_SINCE) come from neomjs/neo's buildScripts/util, never
 * from a copy here. The team is whoever can write to this repository: a run's token is no member of the organisation,
 * so it reads a member's pull request as a contributor's.
 *
 *     node badges/generate.mjs --neo <engine checkout> [--full]
 *         The scheduled run. It reads GitHub (GITHUB_TOKEN raises the limits and is needed to read reviews) and rewrites
 *         every folder under badges/ and the ledger. --full recounts every account, not only those with a new merge.
 *
 *     node badges/generate.mjs --neo <engine checkout> --dry --fixture badges/fixture.json [--out <dir>] [--sheet]
 *         Renders a fixture without the network into <dir>, a temporary folder by default. badges/ is not touched.
 *
 *     node badges/generate.mjs --neo <engine checkout> --dry --since <ISO time> [--merge-pages-since <ISO time>]
 *         A rehearsal against GitHub: what a run would write if BADGES_SINCE (and MERGE_PAGES_SINCE) were those times.
 *
 *     node badges/generate.mjs --neo <engine checkout> --share-images
 *         Draws badges/share-<slug>.png (1200 × 627 px) for every rung from art.mjs via Playwright from <engine checkout>.
 */
import crypto                         from 'node:crypto';
import fs                             from 'node:fs';
import {createRequire}                from 'node:module';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    FORMS,
    SHARE_SIZE,
    extractPlainWords,
    renderBadge,
    renderMergePage,
    renderRecord,
    renderShareImage,
    renderSheet,
    sanitizeSentence
} from './art.mjs';

export const SENTENCE_WINDOW_MS = 24 * 60 * 60 * 1000;

const here          = path.dirname(fileURLToPath(import.meta.url)),
      HOME          = 'https://neomjs.com',
      ORG           = 'neomjs',
      RECORD        = `org:${ORG} is:public is:pr is:merged`,
      REPOSITORY    = process.env.GITHUB_REPOSITORY || `${ORG}/pages`,
      SEARCH_GAP_MS = 2100,     // the search API allows 30 queries a minute
      OVERLAP_MS    = 3600000,  // search indexes a merge late, so a run re-reads the hour before the newest it knows
      FOLDER        = /^[a-z\d][a-z\d-]{0,38}-\d+$/,
      MERGE_FOLDER  = /^[a-z\d][a-z\d-]{0,38}-\d+\/[a-z\d](?:[a-z\d._-]*[a-z\d])?-[1-9]\d*$/,
      // GraphQL, unlike REST, says whether a review's author can push to the repository
      REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $name) {
              pullRequest(number: $number) {
                  reviews(first: 100, after: $cursor) {
                      pageInfo {hasNextPage endCursor}
                      nodes {
                          state body submittedAt createdAt authorCanPushToRepository
                          author {__typename login ... on User {databaseId} ... on Bot {databaseId}}
                      }
                  }
              }
          }
      }`,
      stamp         = time => `${new Date(time).toISOString().slice(0, 19)}Z`,
      defaultWarn   = text => console.warn(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'warning: '}${text}`);

/**
 * @summary Extracts the repository name within the organisation from a GitHub search item or fixture merge entry.
 * @param {Object} merge
 * @returns {String|null}
 */
export function repoOf(merge) {
    if (typeof merge?.repository === 'string' && merge.repository) {
        return merge.repository
    }

    const match = typeof merge?.repository_url === 'string' && merge.repository_url.match(/\/repos\/[^/]+\/([^/]+)$/);

    return match ? match[1] : null
}

/**
 * @summary GitHub's public record. Searches are spaced so that a run stays under the search limit.
 * @param {String} [token] Raises the rate limits, and reading a thread's reviews needs one. `canWrite` needs one that
 * may read collaborator permissions on the target repository
 * @param {Object} [options]
 * @param {Function} [options.fetch=globalThis.fetch] Fetch implementation (overridable in unit tests)
 * @param {Function} [options.warn=defaultWarn] Warning sink
 * @returns {Object} `{account, canWrite, mergedSince, mergesOf, thread}`
 */
export function githubSource(token, {fetch: fetchImpl = globalThis.fetch, warn = defaultWarn} = {}) {
    const headers = {
        Accept                : 'application/vnd.github+json',
        'User-Agent'          : 'neomjs-contributor-badges',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token && {Authorization: `Bearer ${token}`})
    };

    let   lastSearch = 0;
    const writeCache = new Map(),
          repoPermDenied = new Set();

    async function get(url) {
        const response = await fetchImpl(`https://api.github.com${url}`, {headers});

        if (response.status === 404) {
            return null
        }

        if (!response.ok) {
            throw Object.assign(new Error(`GitHub answered ${response.status} to ${url}`), {status: response.status})
        }

        return response.json()
    }

    async function paginate(basePath) {
        const items = [];

        for (let page = 1; ; page++) {
            const sep   = basePath.includes('?') ? '&' : '?',
                  batch = await get(`${basePath}${sep}per_page=100&page=${page}`);

            if (!Array.isArray(batch)) {
                return page === 1 && batch === null ? null : items
            }

            items.push(...batch);

            if (batch.length < 100) {
                return items
            }
        }
    }

    /**
     * @summary Every review of one pull request in the shape of a REST review, plus `canPush`. An incomplete answer ends
     * the run: a thread read as empty would seal a page without its sentence.
     * @param {String} repo Repository name within the organisation
     * @param {Number} number Pull request number
     * @returns {Promise<Object[]>}
     */
    async function reviewsOf(repo, number) {
        const reviews = [];
        let   cursor  = null;

        do {
            const response = await fetchImpl('https://api.github.com/graphql', {
                body   : JSON.stringify({query: REVIEWS_QUERY, variables: {owner: ORG, name: repo, number, cursor}}),
                headers: {...headers, 'Content-Type': 'application/json'},
                method : 'POST'
            });

            if (!response.ok) {
                throw Object.assign(new Error(`GitHub answered ${response.status} to /graphql`), {status: response.status})
            }

            const {data, errors} = await response.json(),
                  connection     = data?.repository?.pullRequest?.reviews;

            // A pull request that no longer answers has no thread, as REST's 404 says for its comments
            if (!connection && errors?.length > 0 && errors.every(error => error.type === 'NOT_FOUND')) {
                return []
            }

            if (errors || !connection) {
                throw new Error(`GitHub listed no reviews of ${ORG}/${repo}#${number} (${errors?.[0]?.message ?? 'no data'}): nothing is written.`)
            }

            for (const {state, body, submittedAt, createdAt, author, authorCanPushToRepository} of connection.nodes) {
                reviews.push({
                    state,
                    body,
                    submitted_at: submittedAt,
                    created_at  : createdAt,
                    user        : author && {login: author.login, id: author.databaseId, type: author.__typename},
                    canPush     : authorCanPushToRepository
                })
            }

            cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null
        } while (cursor);

        return reviews
    }

    async function checkPermission(fullName, login) {
        const key = `${fullName.toLowerCase()}:${login.toLowerCase()}`;

        if (writeCache.has(key)) {
            return writeCache.get(key)
        }

        const permission = (await get(`/repos/${fullName}/collaborators/${encodeURIComponent(login)}/permission`))?.permission;

        if (!['admin', 'maintain', 'write', 'triage', 'read', 'none'].includes(permission)) {
            throw new Error(`GitHub named no permission for ${login} on ${fullName}: nothing is written.`)
        }

        const allowed = ['admin', 'maintain', 'write'].includes(permission);

        writeCache.set(key, allowed);

        return allowed
    }

    async function search(query, extra = {}) {
        const wait = lastSearch + SEARCH_GAP_MS - Date.now();

        if (wait > 0) {
            await new Promise(resolve => setTimeout(resolve, wait))
        }

        lastSearch = Date.now();

        const result = await get(`/search/issues?${new URLSearchParams({q: query, per_page: '100', ...extra})}`);

        if (!result || result.incomplete_results) {
            throw new Error(`GitHub's search gave no complete answer to "${query}"`)
        }

        return result
    }

    // The pages after the first. A page without results ends the run: the count would be short, and nothing is
    // written from a short count.
    async function rest(query, first, extra = {}) {
        const items = first.items;

        for (let page = 2; items.length < first.total_count; page++) {
            const more = (await search(query, {...extra, page: String(page)})).items;

            if (more.length === 0) {
                throw new Error(`GitHub's search listed ${items.length} of ${first.total_count} results for "${query}"`)
            }

            items.push(...more)
        }

        return items
    }

    // A search answers at most 1,000 results, so a window that holds more is read in two halves.
    async function mergedSince(from, to) {
        const query = `${RECORD} merged:${from}..${to}`,
              first = await search(query);

        if (first.total_count > 1000) {
            const middle = stamp((Date.parse(from) + Date.parse(to)) / 2);

            if (middle === from || middle === to) {
                throw new Error(`More than 1,000 merges between ${from} and ${to}`)
            }

            return [...await mergedSince(from, middle), ...await mergedSince(middle, to)]
        }

        return rest(query, first)
    }

    return {
        account    : id => get(`/user/${id}`),
        // Who may write to a repository (defaults to this repository for the team check). For the team check (repo
        // omitted), anything other than a named permission ends the run so a team member is never written as an
        // outside contributor. For a pull request's repository (repo supplied), write access must be proven on that
        // exact repository — never substituted with neomjs/pages permissions on HTTP 403.
        canWrite   : async (login, repo = null) => {
            if (!repo) {
                return checkPermission(REPOSITORY, login)
            }

            const target = `${ORG}/${encodeURIComponent(repo)}`,
                  lower  = `${ORG}/${repo}`.toLowerCase();

            if (repoPermDenied.has(lower)) {
                return false
            }

            try {
                return await checkPermission(target, login)
            } catch (error) {
                if (error.status === 403) {
                    repoPermDenied.add(lower);
                    warn(`Cannot verify write access on ${ORG}/${repo} (HTTP 403): ignoring thread sentences for ${ORG}/${repo}.`);
                    return false
                }

                throw error
            }
        },
        mergedSince,
        // Every merge of one account, oldest first: an association belongs to the repository of a pull request, so
        // only the whole list says which merges came from outside. null stands for an account search cannot list:
        // it answers 422 for a login it may not show, and it lists no more than 1,000 results.
        mergesOf   : async login => {
            const query = `${RECORD} author:${login}`,
                  extra = {order: 'asc', sort: 'created'};

            try {
                const first = await search(query, extra);

                return first.total_count > 1000 ? null : await rest(query, first, extra)
            } catch (error) {
                if (error.status === 422) {
                    return null
                }

                throw error
            }
        },
        // Reviews and issue comments of one pull request, read for merge rows inside the sentence window and once by the
        // sentence repair.
        thread     : async (repo, number) => {
            const reviews  = await reviewsOf(repo, number),
                  comments = await paginate(`/repos/${ORG}/${encodeURIComponent(repo)}/issues/${number}/comments`);

            return {reviews, comments: comments ?? []}
        }
    }
}

/**
 * @summary The same reads from a fixture object, for a run without the network. A review that states no `canPush` gets
 * it from the writer lists, and `stats` counts the thread and per-repository permission requests.
 * @param {Object[]} accounts `{id, login, type, association, unsearchable, writer, merges}` where `merges` is either
 * `{count, first, last, team}` or an explicit list of `{repo, number, mergedAt, association, title, body, reviews, comments}`
 * @param {Object} [extra]
 * @param {Object} [extra.threads={}] Optional map of `<repo>#<number>` → `{reviews, comments}`
 * @param {String[]} [extra.writers=[]] Additional logins with write access across repositories
 * @param {Object} [extra.writersByRepo={}] Optional per-repository writer login lists (`{[repo]: String[]}`)
 * @returns {Object} `{account, canWrite, mergedSince, mergesOf, stats, thread}`
 */
export function fixtureSource(accounts, {threads = {}, writers = [], writersByRepo = {}} = {}) {
    const stats         = {permissionRequests: 0, threadRequests: 0},
          globalWriters = new Set(writers.map(login => login.toLowerCase())),
          repoWriters   = new Map(Object.entries(writersByRepo).map(([repo, list]) => [repo.toLowerCase(), new Set(list.map(login => login.toLowerCase()))])),
          threadLookup  = new Map(Object.entries(threads).map(([key, value]) => [key.toLowerCase(), value]));

    /**
     * @summary Whether the writer lists grant `login` write access to `repo` (any repository without one).
     */
    const mayWrite = (login, repo) => {
        const lower = String(login || '').toLowerCase();

        if (repo && repoWriters.has(repo.toLowerCase())) {
            return repoWriters.get(repo.toLowerCase()).has(lower)
        }

        return globalWriters.has(lower) || Boolean(accounts.find(candidate => candidate.login.toLowerCase() === lower)?.writer)
    };

    const makeItem = (account, {repo = 'neo', number, mergedAt, association = account.association ?? 'CONTRIBUTOR', title = '', body = ''}) => ({
        author_association: association,
        body,
        number,
        pull_request      : {merged_at: mergedAt},
        repository_url    : `https://api.github.com/repos/${ORG}/${repo}`,
        title,
        user              : {id: account.id, login: account.login, type: account.type ?? 'User'}
    });

    const expandMerges = account => {
        if (Array.isArray(account.merges)) {
            return account.merges.map((entry, index) => makeItem(account, {
                association: entry.association ?? account.association ?? 'CONTRIBUTOR',
                body       : entry.body ?? '',
                mergedAt   : entry.mergedAt,
                number     : entry.number ?? index + 1,
                repo       : entry.repo ?? 'neo',
                title      : entry.title ?? ''
            }))
        }

        const base = account.id * 1000;

        return [
            ...Array.from({length: account.merges.count}, (_, index) => makeItem(account, {
                mergedAt: index === account.merges.count - 1 ? account.merges.last : account.merges.first,
                number  : base + index + 1
            })),
            ...Array.from({length: account.merges.team ?? 0}, (_, index) => makeItem(account, {
                association: 'COLLABORATOR',
                mergedAt   : account.merges.first,
                number     : base + account.merges.count + index + 1
            }))
        ]
    };

    for (const account of accounts) {
        if (Array.isArray(account.merges)) {
            for (const [index, entry] of account.merges.entries()) {
                if (entry.reviews || entry.comments) {
                    const key = `${(entry.repo ?? 'neo').toLowerCase()}#${entry.number ?? index + 1}`;

                    threadLookup.set(key, {reviews: entry.reviews ?? [], comments: entry.comments ?? []})
                }
            }
        }
    }

    return {
        account : async id => accounts.find(account => account.id === id) ?? null,
        canWrite: async (login, repo = null) => {
            repo && stats.permissionRequests++;

            return mayWrite(login, repo)
        },
        mergedSince: async (from, to) => accounts.flatMap(account => {
            if (Array.isArray(account.merges)) {
                return expandMerges(account).filter(entry => entry.pull_request.merged_at >= from && entry.pull_request.merged_at <= to)
            }

            return account.merges.last >= from && account.merges.last <= to
                ? [makeItem(account, {mergedAt: account.merges.last, number: account.id * 1000 + Math.max(1, account.merges.count)})]
                : []
        }),
        mergesOf   : async login => {
            const account = accounts.find(candidate => candidate.login.toLowerCase() === login.toLowerCase());

            if (!account) {
                return []
            }

            return account.unsearchable ? null : expandMerges(account)
        },
        stats,
        thread     : async (repo, number) => {
            stats.threadRequests++;

            const entry   = threadLookup.get(`${String(repo).toLowerCase()}#${number}`),
                  reviews = (entry?.reviews ?? []).map(review => ({canPush: mayWrite(review.user?.login, repo), ...review}));

            return {reviews, comments: entry?.comments ?? []}
        }
    }
}

/**
 * @summary Resolves the latest valid `In plain words:` sentence from an independent account with write access to
 * `repo`, across submitted non-dismissed reviews and issue comments of a pull request. Ignores bots, accounts without
 * a numeric id, the pull request author (matched by stable numeric account id even if they later gain write access),
 * and accounts without write access to `repo`; refuses sentences containing addresses or placeholders. A review's
 * `canPush` settles that access, one that is `true` also settles it for its author's comments, and
 * `source.canWrite` answers the rest.
 * @param {Object} options
 * @param {Number} options.authorId Stable numeric GitHub account id of the pull request author
 * @param {String} options.repo Repository name within the organisation
 * @param {Number} options.number Pull request number
 * @param {Object} options.source Data source with `thread(repo, number)` and `canWrite(login, repo)`
 * @param {Function} [options.warn] Warning sink
 * @returns {Promise<String|null>}
 */
export async function resolveThreadSentence({authorId, repo, number, source, warn = defaultWarn}) {
    if (!Number.isSafeInteger(authorId) || authorId <= 0) {
        throw new TypeError(`resolveThreadSentence requires a positive numeric authorId, got ${authorId}`)
    }

    const {reviews = [], comments = []} = (await source.thread(repo, number)) ?? {},
          pushers                       = new Set(reviews.filter(review => review?.canPush === true).map(review => review.user?.id)),
          candidates                    = [];

    for (const [order, review] of reviews.entries()) {
        if (review?.state === 'PENDING' || review?.state === 'DISMISSED') {
            continue
        }

        const raw = extractPlainWords(review?.body);

        if (raw !== null) {
            candidates.push({kind: 0, order, raw, time: review.submitted_at || review.created_at || '', user: review.user, canPush: review.canPush})
        }
    }

    for (const [order, comment] of comments.entries()) {
        const raw = extractPlainWords(comment?.body);

        if (raw !== null) {
            candidates.push({kind: 1, order, raw, time: comment.created_at || comment.updated_at || '', user: comment.user, canPush: pushers.has(comment.user?.id) || undefined})
        }
    }

    candidates.sort((a, b) => a.time.localeCompare(b.time) || a.kind - b.kind || a.order - b.order);

    for (let index = candidates.length - 1; index >= 0; index--) {
        const candidate = candidates[index],
              login     = candidate.user?.login,
              userId    = candidate.user?.id;

        if (!login || login === 'ghost' || candidate.user?.type === 'Bot') {
            continue
        }

        if (!Number.isSafeInteger(userId) || userId <= 0 || userId === authorId) {
            continue
        }

        if (!(candidate.canPush ?? await source.canWrite(login, repo))) {
            continue
        }

        const sentence = sanitizeSentence(candidate.raw);

        if (!sentence) {
            warn(`Merge ${repo}#${number}: refused In plain words line from ${login}; using neutral title.`);
            return null
        }

        return sentence
    }

    return null
}

const tidyMerge = ({repo, number, mergedAt, rung, sentence = null, sealed = false}) => ({
          repo, number, mergedAt, rung, sentence: sentence ?? null, sealed: Boolean(sealed)
      }),
      sortMerges = (merges = []) => [...merges]
          .map(tidyMerge)
          .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.number - b.number),
      tidy       = ({id, logins = [], count, firstMerge, team, merges}) => ({
          id, logins, count, firstMerge, ...(team && {team: true}), ...(merges?.length ? {merges: sortMerges(merges)} : {})
      }),
      seal       = ({cursor, accounts}) => crypto.createHash('sha256').update(JSON.stringify({cursor, accounts})).digest('hex');

export {seal};

/**
 * @summary Brings a ledger into its written shape: accounts by id, merge rows chronologically, fields in one order.
 * @param {Object} ledger `{cursor, sentenceRepair, accounts}`
 * @returns {Object}
 */
export function shape({cursor = null, sentenceRepair = null, accounts = []}) {
    return {cursor, ...(sentenceRepair && {sentenceRepair}), accounts: [...accounts].map(tidy).sort((a, b) => a.id - b.id)}
}

/**
 * @summary Admits the opt-out list: a JSON array of numeric account ids and nothing else. A string such as "4242"
 * equals no account's id, so a list that held one would skip nobody and its holder would keep a folder.
 * @param {Function} read Answers the parsed list; a throw counts as unreadable
 * @returns {Set<Number>}
 */
function admitOptout(read) {
    let list;

    try {
        list = read()
    } catch {
        // refused below, with the same sentence
    }

    if (!Array.isArray(list) || !list.every(id => Number.isSafeInteger(id) && id > 0)) {
        throw new Error('badges/optout.json is not a JSON array of numeric account ids such as [4242]: nothing is written.')
    }

    return new Set(list)
}

/**
 * @summary Ensures every rung in `rungs` has its pre-rendered share image (`badges/share-<slug>.png`) before a run
 * publishes records pointing at it.
 * @param {Object[]} rungs Entries of `RUNGS` from `contributorStanding.mjs`
 */
function assertShareImages(rungs) {
    for (const rung of rungs) {
        const file = `share-${rung.slug}.png`;

        if (!fs.existsSync(path.join(here, file))) {
            throw new Error(`The rung "${rung.slug}" has no share image: badges/${file} is missing.`)
        }
    }
}

/**
 * @summary Renders `badges/share-<slug>.png` for every rung from `art.mjs#renderShareImage` using Playwright
 * installed in the engine checkout (`--neo`). Run once when art or rungs change; scheduled runs never call it.
 * @param {Object[]} rungs Entries of `RUNGS` from `contributorStanding.mjs`
 * @param {String} neo Resolved path to the `neomjs/neo` checkout
 */
async function writeShareImages(rungs, neo) {
    let playwright;

    try {
        playwright = createRequire(path.join(neo, 'package.json'))('playwright')
    } catch (error) {
        throw new Error(`Playwright did not load from ${neo}: ${error.message}`)
    }

    const browser = await playwright.chromium.launch();

    try {
        const page = await browser.newPage({viewport: SHARE_SIZE, deviceScaleFactor: 1});

        for (const rung of rungs) {
            const svg    = renderShareImage({rung, rungs}),
                  target = path.join(here, `share-${rung.slug}.png`);

            await page.setContent(`<!doctype html><html><body style="margin:0;overflow:hidden">${svg}</body></html>`);
            await page.screenshot({path: target, type: 'png'});
            console.log(`badges/share-${rung.slug}.png (${fs.statSync(target).size} bytes)`)
        }
    } finally {
        await browser.close()
    }
}

/**
 * @summary Runs one badge + merge-page generation pass against a fixture or live GitHub source.
 * @param {Object} [options]
 * @param {Boolean} [options.dry=false] Write into a temporary or `--out` directory instead of `badges/`
 * @param {Boolean} [options.full=false] Recount every non-team account in the ledger
 * @param {Boolean} [options.shareImages=false] Regenerate `badges/share-<slug>.png` and exit
 * @param {Boolean} [options.sheet=false] Write `sheet.html` in a dry run
 * @param {String} [options.fixtureFile] Path to a fixture JSON file
 * @param {Object} [options.fixture] In-memory fixture object (for tests)
 * @param {String} [options.neo] Path to the `neomjs/neo` checkout
 * @param {String} [options.out] Output directory for a dry run
 * @param {String|null} [options.since] Override `BADGES_SINCE` (dry runs only)
 * @param {String|null} [options.mergePagesSince] Override `MERGE_PAGES_SINCE` (dry runs only)
 * @param {Number} [options.sentenceWindowMs] Override sentence sealing window in ms
 * @param {Object} [options.source] Prebuilt source override (for tests)
 * @param {Function} [options.warn] Warning callback
 * @param {Function} [options.log] Info log callback
 * @returns {Promise<Object>} Run summary (`{folders, ledger, mergePages, root, source, warnings}`)
 */
export async function run(options = {}) {
    const dry              = Boolean(options.dry),
          full             = Boolean(options.full),
          shareImages      = Boolean(options.shareImages),
          sheet            = Boolean(options.sheet),
          fixtureFile      = options.fixtureFile,
          neo              = path.resolve(options.neo ?? path.join(here, '../../neo')),
          util             = file => import(pathToFileURL(path.join(neo, 'buildScripts/util', file)).href),
          warnings         = [],
          warn             = text => { warnings.push(text); (options.warn ?? defaultWarn)(text) },
          log              = options.log ?? console.log,
          hasSinceOverride = options.since !== undefined,
          hasMergeOverride = options.mergePagesSince !== undefined;

    if (shareImages && (dry || fixtureFile || options.fixture || hasSinceOverride || hasMergeOverride)) {
        throw new Error('--share-images cannot be combined with --dry, --fixture, --since or --merge-pages-since.')
    }

    if ((fixtureFile || options.fixture || hasSinceOverride || hasMergeOverride) && !dry) {
        throw new Error('--fixture, --since and --merge-pages-since write nothing under badges/: add --dry.')
    }

    const [{isOutsideHuman}, {BADGES_SINCE, MERGE_PAGES_SINCE, RUNGS, badgeFolder, badgeLine, hasMergePage, mergePageFolder, mergePageUrl, standing}] =
              await Promise.all([util('claimResponse.mjs'), util('contributorStanding.mjs')]).catch(error => {
                  throw new Error(`The standing module of neomjs/neo did not load from ${neo}: ${error.message}`)
              });

    if (shareImages) {
        await writeShareImages(RUNGS, neo);
        return {folders: 0, ledger: null, mergePages: 0, root: here, source: null, warnings}
    }

    const fixture          = options.fixture ?? (fixtureFile ? JSON.parse(fs.readFileSync(fixtureFile, 'utf8')) : null),
          since            = hasSinceOverride ? options.since : (fixture && 'badgesSince' in fixture ? fixture.badgesSince : BADGES_SINCE),
          mergePagesSince  = hasMergeOverride ? options.mergePagesSince : (fixture && 'mergePagesSince' in fixture ? fixture.mergePagesSince : MERGE_PAGES_SINCE),
          sentenceWindowMs = options.sentenceWindowMs ?? fixture?.sentenceWindowMs ?? SENTENCE_WINDOW_MS;

    if (!since) {
        log('BADGES_SINCE is unset: no folder is written and none is removed.');
        return {folders: 0, ledger: null, mergePages: 0, root: null, source: null, warnings}
    }

    if (mergePagesSince !== null) {
        // Fail fast on a malformed cutover timestamp instead of silently leaving merge pages off
        hasMergePage('1970-01-01T00:00:00Z', mergePagesSince)
    }

    assertShareImages(RUNGS);

    const stored = fixture ? fixture.ledger : JSON.parse(fs.readFileSync(path.join(here, 'ledger.json'), 'utf8')),
          ledger = shape(stored),
          // The run seals the ledger it writes. A ledger whose seal does not match was edited by hand, and nothing of
          // it is used: which accounts hold a badge, their counts, their logins and the cursor all come from GitHub
          // again. What GitHub cannot give back goes with it: an earlier login, and the standing an account held
          // before it joined the team. A fixture is sealed unless it says `sealed: false`.
          sealed = fixture ? fixture.sealed !== false : stored.digest === seal(ledger),
          // A ledger without sentenceRepair owes one read of every row without a sentence; a fixture says so with null
          repair = fixture ? stored.sentenceRepair === null : !stored.sentenceRepair,
          optout = admitOptout(() => fixture ? fixture.optout : JSON.parse(fs.readFileSync(path.join(here, 'optout.json'), 'utf8'))),
          source = options.source ?? (fixture
              ? fixtureSource(fixture.accounts, {threads: fixture.threads, writers: fixture.writers, writersByRepo: fixture.writersByRepo})
              : githubSource(process.env.GITHUB_TOKEN, {warn})),
          now    = stamp(fixture?.now ?? Date.now()),
          nowMs  = Date.parse(now),
          byId   = new Map(sealed ? ledger.accounts.map(account => [account.id, account]) : []),
          due    = new Set(),
          // The engine names the folders and refuses a login or repository GitHub/Pages should not write
          folderOf = (login, id) => {
              try {
                  const folder = badgeFolder(login, id);

                  return FOLDER.test(folder) ? folder : null
              } catch {
                  return null
              }
          },
          mergeFolderOf = (login, id, repo, number) => {
              try {
                  const folder = mergePageFolder(login, id, repo, number);

                  return MERGE_FOLDER.test(folder) && !folder.includes('..') ? folder : null
              } catch {
                  return null
              }
          };

    if (!sealed) {
        warn(`badges/ledger.json was changed by hand: its ${ledger.accounts.length} accounts are set aside, and every account is read again from GitHub.`);
        ledger.cursor = null
    }

    const prevCursor = ledger.cursor,
          from       = stamp(Math.max(Date.parse(since), ledger.cursor ? Date.parse(ledger.cursor) - OVERLAP_MS : 0)),
          lastMerge  = new Map();

    // 1. Who merged since the last run. An account enters the ledger only here, so only after the launch. The
    // cursor is not moved yet: step 2 decides which of these accounts stay outside the team.
    for (const merge of await source.mergedSince(from, now)) {
        const {id} = merge.user;

        if (isOutsideHuman(merge) && !optout.has(id)) {
            byId.has(id) || byId.set(id, tidy({id}));
            due.add(id);

            const mergedAt = merge.pull_request.merged_at;

            if (!lastMerge.has(id) || mergedAt > lastMerge.get(id)) {
                lastMerge.set(id, mergedAt)
            }
        }
    }

    for (const id of optout) {
        byId.delete(id)
    }

    if (sealed && full) {
        // An account that joined the team keeps its last outside standing and is not counted again
        byId.forEach(account => account.team || due.add(account.id))
    }

    // 2. The whole record of each account that is due
    for (const id of due) {
        const account = byId.get(id),
              user    = await source.account(id),
              named   = user && user.type !== 'Bot' && folderOf(user.login, id),
              // GitHub answers a pull request's association for whoever asks, and this run is no member of the
              // organisation: a member's merge reads as a contributor's. So the team is asked for first, and none of
              // its merges counts as outside
              team    = Boolean(named) && await source.canWrite(user.login),
              merges  = !named ? null : team ? [] : await source.mergesOf(user.login);

        if (!merges) {
            // An account that holds a standing keeps it; one that was about to enter is not written
            const kept = account.count > 0,
                  why  = !user ? 'no longer answers' : !named ? `has no badge folder (${JSON.stringify(user.login)})` : `(${user.login}) cannot be searched`;

            warn(`Account ${id} ${why}: ${kept ? 'left as it was' : 'not written'}.`);
            kept || byId.delete(id);
            continue
        }

        const outside = merges.filter(isOutsideHuman),
              ordered = [...outside].sort((a, b) =>
                  String(a.pull_request?.merged_at || '').localeCompare(String(b.pull_request?.merged_at || '')) ||
                  String(repoOf(a) || '').toLowerCase().localeCompare(String(repoOf(b) || '').toLowerCase()) ||
                  (Number(a.number) || 0) - (Number(b.number) || 0)
              );

        account.logins = [...account.logins.filter(login => login.toLowerCase() !== user.login.toLowerCase()), user.login];

        if (outside.length === 0 && !(account.count > 0)) {
            // Nothing from outside and no standing to keep: the account joined the team before a run saw it, or
            // search lists nothing for it, as for GitHub's placeholder of a deleted account. It is not written
            byId.delete(id);
            continue
        }

        if (team || (merges.length > 0 && outside.length === 0)) {
            // The account joined the team: it keeps the standing it holds
            account.team = true;
            continue
        }

        const existing     = new Map((account.merges ?? []).map(row => [`${row.repo.toLowerCase()}#${row.number}`, row])),
              orderedKeys  = new Set(ordered.map(merge => `${String(repoOf(merge) || '').toLowerCase()}#${Number(merge.number)}`)),
              missingKnown = (account.merges ?? []).filter(row => !orderedKeys.has(`${row.repo.toLowerCase()}#${row.number}`)),
              reconciled   = [
                  ...ordered.map(merge => ({
                      merge,
                      mergedAt: merge.pull_request?.merged_at || '',
                      number  : Number(merge.number) || 0,
                      repo    : repoOf(merge) || ''
                  })),
                  ...missingKnown.map(row => ({
                      merge   : null,
                      mergedAt: row.mergedAt,
                      number  : row.number,
                      repo    : row.repo
                  }))
              ].sort((a, b) =>
                  String(a.mergedAt).localeCompare(String(b.mergedAt)) ||
                  String(a.repo).toLowerCase().localeCompare(String(b.repo).toLowerCase()) ||
                  a.number - b.number
              ),
              priorCount   = account.count ?? 0;

        if (missingKnown.length > 0) {
            warn(`${user.login} search omitted ${missingKnown.length} recorded merge(s); reconciled from ledger.`)
        }

        if (reconciled.length < priorCount) {
            // Search sometimes answers low for a while; a count that is right never goes down by itself
            warn(`${user.login} has ${reconciled.length} outside merges on record, fewer than the ${priorCount} counted before: the count stays.`)
        }

        const firstMissing    = Boolean(account.firstMerge) && (!reconciled[0]?.mergedAt || reconciled[0].mergedAt > account.firstMerge),
              priorIncomplete = reconciled.length < priorCount ||
                  firstMissing ||
                  (missingKnown.length > 0 && priorCount > existing.size) ||
                  (priorCount > 0 && Boolean(prevCursor) && reconciled.filter(entry => entry.mergedAt <= prevCursor).length < priorCount);

        account.count      = Math.max(priorCount, reconciled.length);
        account.firstMerge = [account.firstMerge, reconciled[0]?.mergedAt].filter(Boolean).sort()[0];
        delete account.team;

        // 2a. Record newly seen post-cutover merges with frozen rung and day. Existing rows keep their frozen rung/day.
        // If search omitted unrecorded prior history, defer first attribution of new merges rather than sealing a wrong rung.
        if (mergePagesSince !== null) {
            let deferred = 0;

            for (let index = 0; index < reconciled.length; index++) {
                const entry    = reconciled[index],
                      mergedAt = entry.mergedAt;

                if (!entry.merge || !hasMergePage(mergedAt, mergePagesSince)) {
                    continue
                }

                const repo   = entry.repo,
                      number = entry.number;

                if (!mergeFolderOf(user.login, id, repo, number)) {
                    warn(`Merge ${repo || '(unknown)'}#${Number.isSafeInteger(number) && number > 0 ? number : '?'} for account ${id} has no merge page folder: skipped.`);
                    continue
                }

                const key = `${repo.toLowerCase()}#${number}`;

                if (!existing.has(key)) {
                    if (priorIncomplete) {
                        deferred++;
                        continue
                    }

                    const countAtMerge = Math.max(1, account.count - (reconciled.length - 1 - index)),
                          {rung}       = standing(countAtMerge);

                    existing.set(key, tidyMerge({repo, number, mergedAt, rung: rung.slug, sentence: null, sealed: false}))
                }
            }

            if (deferred > 0) {
                warn(`${user.login} has an incomplete merge history from search: deferred ${deferred} new merge page(s) until a complete recount.`)
            }

            if (existing.size > 0) {
                account.merges = sortMerges([...existing.values()])
            }
        }
    }

    // Only a merge whose account the run kept outside the team moves the cursor. A team account's merge reads as a
    // contributor's to the run's token, so it is only known after step 2.
    for (const [id, mergedAt] of lastMerge) {
        const account = byId.get(id);

        if (account && !account.team && (!ledger.cursor || mergedAt > ledger.cursor)) {
            ledger.cursor = mergedAt
        }
    }

    // 2b. Refresh sentences for eligible unsealed merge rows strictly inside the open window, and seal once expired.
    // Cutover-ineligible rows are never read from GitHub; expired and sealed ones only by the sentence repair, which
    // reads each eligible row without a sentence once.
    if (mergePagesSince !== null) {
        for (const account of byId.values()) {
            for (const row of account.merges ?? []) {
                const repairing = repair && row.sentence === null;

                if ((row.sealed && !repairing) || !hasMergePage(row.mergedAt, mergePagesSince)) {
                    continue
                }

                const mergedMs = Date.parse(row.mergedAt),
                      expired  = !Number.isFinite(mergedMs) || nowMs >= mergedMs + sentenceWindowMs;

                if (!expired || repairing) {
                    const sentence = await resolveThreadSentence({
                        authorId: account.id,
                        number  : row.number,
                        repo    : row.repo,
                        source,
                        warn
                    });

                    if (sentence && sentence !== row.sentence) {
                        log(`Merge ${row.repo}#${row.number}: ${sentence}`)
                    }

                    row.sentence = sentence
                }

                row.sealed ||= expired
            }
        }

        if (repair) {
            ledger.sentenceRepair = now
        }
    }

    // 3. Every folder and merge page again, from the ledger alone
    const folders    = new Map();
    let   mergePages = 0;

    for (const account of byId.values()) {
        const login                   = account.logins.at(-1),
              {rung, next, remaining} = standing(account.count ?? 0);

        if (!rung || !login || !account.firstMerge) {
            continue
        }

        const current = folderOf(login, account.id);

        if (!current) {
            warn(`Account ${account.id} has no badge folder (${JSON.stringify(login)}): not written.`);
            continue
        }

        const lines         = Object.fromEntries(FORMS.map(form => [form.key, badgeLine(login, account.id, form.key)])),
              badges        = FORMS.map(form => [`${form.key}.svg`, renderBadge(form.key, {login, rung, rungs: RUNGS})]),
              recordAddress = `${HOME}/badges/${current}/`;

        for (const name of account.logins) {
            const folder = folderOf(name, account.id);

            // An earlier login without a folder is passed over; the current one is written
            if (folder) {
                const files = Object.fromEntries([...badges, ['index.html', renderRecord({
                    ...account, folder: current, formerLogin: folder === current ? null : name, lines, login, next, remaining, rung
                })]]);

                if (mergePagesSince !== null) {
                    for (const row of account.merges ?? []) {
                        if (!hasMergePage(row.mergedAt, mergePagesSince)) {
                            continue
                        }

                        const mergeRung = RUNGS.find(entry => entry.slug === row.rung);

                        if (!mergeRung) {
                            throw new Error(`The rung "${row.rung}" has no entry in RUNGS.`)
                        }

                        const mergeFolder = mergeFolderOf(name, account.id, row.repo, row.number);

                        if (!mergeFolder) {
                            warn(`Merge ${row.repo}#${row.number} for account ${account.id} has no merge page folder: skipped.`);
                            continue
                        }

                        const subFolder = mergeFolder.slice(folder.length + 1),
                              address   = mergePageUrl(login, account.id, row.repo, row.number);

                        files[`${subFolder}/index.html`] = renderMergePage({
                            address,
                            formerLogin: folder === current ? null : name,
                            id         : account.id,
                            login,
                            mergedAt   : row.mergedAt,
                            number     : row.number,
                            recordAddress,
                            repo       : row.repo,
                            rung       : mergeRung,
                            sentence   : row.sentence
                        });
                        mergePages++
                    }
                }

                folders.set(folder, files)
            }
        }
    }

    const written = shape({accounts: [...byId.values()], cursor: ledger.cursor, sentenceRepair: ledger.sentenceRepair}),
          root    = !dry ? here : options.out ? path.resolve(options.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'neo-badges-'));

    if (dry) {
        fs.mkdirSync(root, {recursive: true});

        if (fs.readdirSync(root).length > 0) {
            throw new Error(`${root} is not empty.`)
        }
    } else {
        // A folder nobody would write again goes: a hand-made one, or that of an account that asked to be left out
        fs.readdirSync(root, {withFileTypes: true})
            .filter(entry => entry.isDirectory())
            .forEach(entry => fs.rmSync(path.join(root, entry.name), {force: true, recursive: true}))
    }

    for (const [folder, files] of folders) {
        fs.mkdirSync(path.join(root, folder), {recursive: true});

        for (const [name, content] of Object.entries(files)) {
            const target = path.join(root, folder, name);

            fs.mkdirSync(path.dirname(target), {recursive: true});
            fs.writeFileSync(target, content)
        }
    }

    const sealedLedger = {...written, digest: seal(written)};

    fs.writeFileSync(path.join(root, 'ledger.json'), `${JSON.stringify(sealedLedger, null, 2)}\n`);

    if (dry && sheet) {
        fs.writeFileSync(path.join(root, 'sheet.html'), renderSheet([...folders.keys()]))
    }

    const rows    = written.accounts.flatMap(account => account.merges ?? []),
          carried = rows.filter(row => row.sentence).length;

    log(`${folders.size} folders (${mergePages} merge pages) for ${written.accounts.length} accounts in the ledger, ${due.size} recounted, merges read from ${from}, ${carried} of ${rows.length} merge rows carry a sentence${dry ? `\n${root}` : ''}`);

    return {folders: folders.size, ledger: sealedLedger, mergePages, root, source, warnings}
}

async function main() {
    const args   = process.argv.slice(2),
          flag   = name => args.includes(name),
          option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

    await run({
        dry            : flag('--dry'),
        fixtureFile    : option('--fixture'),
        full           : flag('--full'),
        mergePagesSince: args.includes('--merge-pages-since') ? option('--merge-pages-since') : undefined,
        neo            : option('--neo'),
        out            : option('--out'),
        shareImages    : flag('--share-images'),
        sheet          : flag('--sheet'),
        since          : args.includes('--since') ? option('--since') : undefined
    })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message}` : error.message);
        process.exit(1)
    })
}
