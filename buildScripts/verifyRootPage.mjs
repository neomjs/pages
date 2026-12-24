/**
 * @module buildScripts.verifyRootPage
 * @summary Serves the generated GitHub Pages tree locally and loads the root document in WebKit (desktop and
 * iPhone 15), Chromium and Firefox. Every load must reach `.neo-viewport` and keep its loader requests under
 * `/dist/production/`, so a base-URL regression like neomjs/pages#101 stops the deploy before it is pushed (#102).
 */
import {createReadStream, existsSync, lstatSync, readFileSync, statSync} from 'node:fs';
import {createServer} from 'node:http';
import {extname, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export const EXPECTED_SELECTOR   = '.neo-viewport';
export const PRODUCTION_PREFIX   = '/dist/production/';
export const REQUIRED_LOADER_PATHS = [
    '/dist/production/src/MicroLoader.mjs',
    '/dist/production/main.js'
];

const MIME_TYPES = {
    '.css'  : 'text/css; charset=utf-8',
    '.html' : 'text/html; charset=utf-8',
    '.ico'  : 'image/x-icon',
    '.js'   : 'text/javascript; charset=utf-8',
    '.json' : 'application/json; charset=utf-8',
    '.mjs'  : 'text/javascript; charset=utf-8',
    '.png'  : 'image/png',
    '.svg'  : 'image/svg+xml',
    '.txt'  : 'text/plain; charset=utf-8',
    '.woff' : 'font/woff',
    '.woff2': 'font/woff2'
};

const IGNORED_REQUEST_PATHS = new Set(['/favicon.ico']);
// The boot guard imports MicroLoader.mjs and the loader imports main.js. Only those requests belong to the
// production root contract; the rendered Portal legitimately reads root `resources/` and `dist/monaco/` links too.
const LOADER_REQUEST_NAMES = new Set(['MicroLoader.mjs', 'main.js']);

/**
 * @summary Resolves a URL pathname beneath `rootDir`, following a Windows git symlink stub (a plain file holding
 * the link target when `core.symlinks=false`) for the first path segment as the deploy's checked-out links do.
 * @param {String} rootDir
 * @param {String} pathname
 * @returns {String|null}
 */
export function resolveSitePath(rootDir, pathname) {
    const root     = resolve(rootDir);
    const relative = pathname.replace(/^\/+/, '');

    const direct = resolve(root, relative);
    if (direct !== root && !direct.startsWith(root + sep)) {
        return null;
    }

    if (existsSync(direct)) {
        return direct;
    }

    // On Windows checkouts of this repository the root route links can be plain files carrying `./node_modules/...`.
    // Follow that stub only when its target is a relative path inside the served tree.
    const [firstSegment, ...rest] = relative.split('/');
    if (!firstSegment) {
        return null;
    }

    const stubPath = resolve(root, firstSegment);
    if (!stubPath.startsWith(root + sep)) {
        return null;
    }

    let stubStats;

    try {
        stubStats = lstatSync(stubPath);
    } catch {
        return direct;
    }

    if (!stubStats.isFile()) {
        return direct;
    }

    try {
        const target = readFileSync(stubPath, 'utf8').trim();
        if (target.length > 1024 || !/^\.{1,2}[\\/]/.test(target)) {
            return direct;
        }
        const targetPath = resolve(root, target);
        if (targetPath !== root && !targetPath.startsWith(root + sep)) {
            return null;
        }
        const resolved = resolve(targetPath, ...rest);
        return resolved === root || resolved.startsWith(root + sep) ? resolved : null;
    } catch {
        return direct;
    }
}

/**
 * @summary Starts a read-only HTTP server for the generated site tree on an ephemeral loopback port.
 * @param {String} rootDir
 * @returns {Promise<{origin: String, close: () => Promise<void>}>}
 */
export async function startStaticServer(rootDir) {
    const server = createServer((request, response) => {
        try {
            if (request.method !== 'GET' && request.method !== 'HEAD') {
                response.writeHead(405, {'allow': 'GET, HEAD'});
                response.end();
                return;
            }

            const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
            const filePath = resolveSitePath(rootDir, pathname);

            if (!filePath) {
                response.writeHead(403);
                response.end('Forbidden');
                return;
            }

            let stats;
            try {
                stats = statSync(filePath);
            } catch {
                response.writeHead(404);
                response.end('Not found');
                return;
            }

            const finalPath = stats.isDirectory() ? resolve(filePath, 'index.html') : filePath;
            if (stats.isDirectory()) {
                try {
                    stats = statSync(finalPath);
                } catch {
                    response.writeHead(404);
                    response.end('Not found');
                    return;
                }
            }

            if (!stats.isFile()) {
                response.writeHead(404);
                response.end('Not found');
                return;
            }

            response.writeHead(200, {
                'cache-control' : 'no-store',
                'content-length': stats.size,
                'content-type'  : MIME_TYPES[extname(finalPath).toLowerCase()] ?? 'application/octet-stream'
            });

            if (request.method === 'HEAD') {
                response.end();
            } else {
                createReadStream(finalPath).pipe(response);
            }
        } catch {
            response.writeHead(400);
            response.end('Bad request');
        }
    });

    const sockets = new Set();

    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });

    await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
    });

    const {port} = server.address();

    return {
        origin: `http://127.0.0.1:${port}`,
        close : () => new Promise((resolveClose, rejectClose) => {
            server.close(error => error ? rejectClose(error) : resolveClose());
            server.closeAllConnections?.();
            for (const socket of sockets) {
                socket.destroy();
            }
        })
    };
}

/**
 * @summary Formats one observed request for diagnostics.
 * @param {{pathname: String, status: Number|null, failure?: String}} request
 * @returns {String}
 */
function formatRequest(request) {
    return request.status === null
        ? `failed(${request.failure || 'request failed'}) ${request.pathname}`
        : `${request.status} ${request.pathname}`;
}

/**
 * @summary Classifies one engine load from its observed requests and selector result.
 * @param {Object} result
 * @param {String} result.name
 * @param {{pathname: String, status: Number|null, failure?: String}[]} result.requests
 * @param {Boolean} result.viewportFound
 * @param {String|null} [result.navigationError]
 * @param {Number} [result.durationMs]
 * @returns {{name: String, ok: Boolean, problems: String[], requests: Object[], viewportFound: Boolean, durationMs: Number}}
 */
export function evaluatePageLoad({name, requests, viewportFound, navigationError = null, durationMs = 0}) {
    const problems = [];
    const addProblem = problem => {
        if (!problems.includes(problem)) {
            problems.push(problem);
        }
    };

    if (navigationError) {
        addProblem(`navigation failed: ${navigationError}`);
    }
    if (!viewportFound) {
        addProblem(`missing ${EXPECTED_SELECTOR}`);
    }

    const outsideLoader = [];
    const failedRequests = [];

    for (const request of requests) {
        if (request.status === null || request.status >= 400) {
            failedRequests.push(formatRequest(request));
        }
        const baseName = request.pathname.split('/').pop();
        if (LOADER_REQUEST_NAMES.has(baseName) && !request.pathname.startsWith(PRODUCTION_PREFIX)) {
            outsideLoader.push(formatRequest(request));
        }
    }

    if (outsideLoader.length) {
        addProblem(`loader requests outside ${PRODUCTION_PREFIX}: ${outsideLoader.join(', ')}`);
    }
    if (failedRequests.length) {
        addProblem(`failed requests: ${failedRequests.join(', ')}`);
    }

    const missingLoaders = REQUIRED_LOADER_PATHS.filter(path => !requests.some(request =>
        request.pathname === path && typeof request.status === 'number' && request.status < 400
    ));

    if (missingLoaders.length) {
        addProblem(`missing loader requests under ${PRODUCTION_PREFIX}: ${missingLoaders.join(', ')}`);
    }

    return {
        name,
        ok: problems.length === 0,
        problems,
        requests,
        viewportFound,
        durationMs
    };
}

/**
 * @summary Formats a failed engine load with the engine, observed requests and expected selector.
 * @param {{name: String, problems: String[], requests: Object[]}} result
 * @returns {String}
 */
export function formatPageFailure(result) {
    const requests = result.requests.length
        ? result.requests.map(formatRequest).join(', ')
        : '(none)';

    return `[${result.name}] ${result.problems.join('; ')} | requests: ${requests} | expected selector: ${EXPECTED_SELECTOR}`;
}

/**
 * @summary Default browser profiles: WebKit desktop + iPhone 15, Chromium desktop and Firefox desktop.
 * @param {Object} playwright The imported `playwright` module.
 * @returns {{name: String, engine: 'webkit'|'chromium'|'firefox', contextOptions: Object}[]}
 */
export function createDefaultProfiles(playwright) {
    const {devices} = playwright;

    return [
        {name: 'webkit-desktop',    engine: 'webkit',   contextOptions: devices['Desktop Safari']},
        {name: 'webkit-iphone-15',  engine: 'webkit',   contextOptions: devices['iPhone 15']},
        {name: 'chromium-desktop',  engine: 'chromium', contextOptions: devices['Desktop Chrome']},
        {name: 'firefox-desktop',   engine: 'firefox',  contextOptions: devices['Desktop Firefox']}
    ];
}

/**
 * @summary Performs one bounded page load for a browser profile and records its requests and selector result.
 * @param {{name: String, engine: String, contextOptions: Object}} profile
 * @param {String} origin
 * @param {Object} playwright
 * @param {Number} timeoutMs
 * @returns {Promise<Object>}
 */
async function verifyProfile(profile, origin, playwright, timeoutMs) {
    const started = Date.now();
    const requests = [];
    let browser;
    let viewportFound = false;
    let navigationError = null;
    let requestsSnapshot = requests;

    try {
        const browserType = playwright[profile.engine];
        if (!browserType) {
            throw new Error(`unknown browser engine "${profile.engine}"`);
        }

        browser = await browserType.launch({timeout: timeoutMs});
        const context = await browser.newContext(profile.contextOptions);
        const page     = await context.newPage();

        page.on('response', response => {
            try {
                const url = new URL(response.url());
                if (url.origin !== origin || IGNORED_REQUEST_PATHS.has(url.pathname)) {
                    return;
                }
                requests.push({pathname: url.pathname, status: response.status()});
            } catch {}
        });
        page.on('requestfailed', request => {
            try {
                const url = new URL(request.url());
                if (url.origin !== origin || IGNORED_REQUEST_PATHS.has(url.pathname)) {
                    return;
                }
                requests.push({
                    pathname: url.pathname,
                    status  : null,
                    failure : request.failure()?.errorText || 'request failed'
                });
            } catch {}
        });

        const deadline = Date.now() + timeoutMs;

        try {
            await page.goto(`${origin}/`, {timeout: timeoutMs, waitUntil: 'load'});
        } catch (error) {
            navigationError = String(error?.message || error).split('\n')[0];
        }

        if (!navigationError) {
            try {
                await page.waitForSelector(EXPECTED_SELECTOR, {
                    state  : 'attached',
                    timeout: Math.max(1, deadline - Date.now())
                });
                viewportFound = true;
            } catch {
                viewportFound = false;
            }
        }

        requestsSnapshot = [...requests];
    } catch (error) {
        requestsSnapshot = [...requests];
        let message = String(error?.message || error).split('\n')[0];
        if (/Executable doesn't exist/i.test(message)) {
            message += "; run 'npx playwright install chromium firefox webkit'";
        }
        navigationError = message;
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
    }

    return evaluatePageLoad({
        name: profile.name,
        requests: requestsSnapshot,
        viewportFound,
        navigationError,
        durationMs: Date.now() - started
    });
}

/**
 * @summary Serves `rootDir` and verifies the generated root page in every browser profile.
 * @param {Object}   [options]
 * @param {String}   [options.rootDir]     Site root to serve (default: repository root).
 * @param {Object[]} [options.profiles]    Browser profiles; defaults to WebKit desktop + iPhone 15, Chromium, Firefox.
 * @param {Number}   [options.timeoutMs=30000] Per-profile load deadline.
 * @returns {Promise<Object[]>} One result per profile, including failed profiles.
 */
export async function verifyRootPage({rootDir = resolve(fileURLToPath(new URL('..', import.meta.url))), profiles, timeoutMs = 30000} = {}) {
    let playwright;

    try {
        playwright = await import('playwright');
    } catch (error) {
        throw new Error("Playwright is required for the root page check; run 'npm install' and 'npx playwright install chromium firefox webkit'.", {cause: error});
    }

    const activeProfiles = profiles ?? createDefaultProfiles(playwright);
    const {origin, close} = await startStaticServer(rootDir);

    try {
        const results = [];

        // Launch and close browsers one at a time so every profile gets one bounded load and its failures
        // stay attributed to that engine.
        for (const profile of activeProfiles) {
            results.push(await verifyProfile(profile, origin, playwright, timeoutMs));
        }

        return results;
    } finally {
        await close();
    }
}

const entryArg  = process.argv[1] ? resolve(process.argv[1]) : null;
const isDirectRun = Boolean(entryArg && existsSync(entryArg)) &&
    resolve(fileURLToPath(import.meta.url)) === entryArg;

if (isDirectRun) {
    const args = process.argv.slice(2);
    const readOption = name => {
        const index = args.indexOf(name);
        return index === -1 ? undefined : args[index + 1];
    };

    const rootOption = readOption('--root');
    if (args.includes('--root') && !rootOption) {
        console.error('verifyRootPage: --root requires a directory.');
        process.exit(1);
    }

    const rootDir   = resolve(rootOption ?? fileURLToPath(new URL('..', import.meta.url)));
    const timeoutMs = Number(readOption('--timeout-ms') ?? 30000);

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        console.error('verifyRootPage: --timeout-ms must be a positive number.');
        process.exit(1);
    }

    verifyRootPage({rootDir, timeoutMs}).then(results => {
        const failed = results.filter(result => !result.ok);

        for (const result of results) {
            if (result.ok) {
                console.log(`  ${result.name}: reached ${EXPECTED_SELECTOR} in ${result.durationMs} ms (${result.requests.length} requests; loader requests under ${PRODUCTION_PREFIX}).`);
            } else {
                console.error(`  ${formatPageFailure(result)}`);
            }
        }

        if (failed.length) {
            console.error(`Root page check failed in ${failed.length} of ${results.length} engine load(s); deploy stopped before commit/push.`);
            process.exit(1);
        }

        console.log(`Root page check passed in ${results.map(result => result.name).join(', ')}.`);
    }).catch(error => {
        console.error(`Root page check failed: ${error.message}`);
        process.exit(1);
    });
}
