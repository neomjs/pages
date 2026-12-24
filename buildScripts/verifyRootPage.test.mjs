import assert          from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}        from 'node:os';
import {join, resolve} from 'node:path';
import test            from 'node:test';
import {
    EXPECTED_SELECTOR,
    PRODUCTION_PREFIX,
    evaluatePageLoad,
    formatPageFailure,
    resolveSitePath,
    verifyRootPage
} from './verifyRootPage.mjs';

test('evaluatePageLoad accepts a rendered viewport with production loader requests', () => {
    const result = evaluatePageLoad({
        name: 'webkit-desktop',
        requests: [
            {pathname: '/', status: 200},
            {pathname: `${PRODUCTION_PREFIX}src/MicroLoader.mjs`, status: 200},
            {pathname: `${PRODUCTION_PREFIX}main.js`, status: 200},
            {pathname: `${PRODUCTION_PREFIX}chunks/main/718.js`, status: 200}
        ],
        viewportFound: true,
        durationMs: 1234
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
    assert.equal(result.viewportFound, true);
    assert.equal(result.durationMs, 1234);
});

test('evaluatePageLoad reports the engine, observed requests and missing selector for the pre-#101 WebKit page', () => {
    const result = evaluatePageLoad({
        name: 'webkit-desktop',
        requests: [
            {pathname: '/', status: 200},
            {pathname: '/src/MicroLoader.mjs', status: 200},
            {pathname: '/main.js', status: 404}
        ],
        viewportFound: false,
        durationMs: 30000
    });

    assert.equal(result.ok, false);

    const message = formatPageFailure(result);

    assert.match(message, /webkit-desktop/);
    assert.ok(message.includes(`missing ${EXPECTED_SELECTOR}`));
    assert.match(message, /200 \/src\/MicroLoader\.mjs/);
    assert.match(message, /404 \/main\.js/);
    assert.match(message, /loader requests outside \/dist\/production\//);
    assert.ok(message.endsWith(`expected selector: ${EXPECTED_SELECTOR}`));
});

test('evaluatePageLoad rejects a rendered selector when loader requests escape production', () => {
    const result = evaluatePageLoad({
        name: 'chromium-desktop',
        requests: [
            {pathname: '/', status: 200},
            {pathname: '/src/MicroLoader.mjs', status: 200},
            {pathname: `${PRODUCTION_PREFIX}main.js`, status: 200}
        ],
        viewportFound: true
    });

    assert.equal(result.ok, false);
    assert.ok(result.problems.some(problem => problem.includes('loader requests outside /dist/production/')));
    assert.ok(result.problems.some(problem => problem.includes('missing loader requests under /dist/production/')));
});

test('resolveSitePath follows a tracked-link target file inside the root and rejects escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'neo-site-path-'));

    try {
        mkdirSync(join(root, 'node_modules/neo.mjs/dist/production'), {recursive: true});
        writeFileSync(join(root, 'node_modules/neo.mjs/dist/production/main.js'), 'export default 1;');
        writeFileSync(join(root, 'dist'), './node_modules/neo.mjs/dist/\n');

        assert.equal(
            resolveSitePath(root, '/dist/production/main.js'),
            resolve(root, 'node_modules/neo.mjs/dist/production/main.js')
        );
        assert.equal(resolveSitePath(root, '/../outside.js'), null);

        writeFileSync(join(root, 'escape'), '../outside\n');
        assert.equal(resolveSitePath(root, '/escape/secret.txt'), null);
    } finally {
        rmSync(root, {force: true, recursive: true});
    }
});

async function playwrightAvailability() {
    try {
        const playwright = await import('playwright');
        const missing = ['chromium', 'firefox', 'webkit']
            .filter(name => !existsSync(playwright[name].executablePath()));

        return missing.length
            ? {skip: `Playwright browsers not installed (${missing.join(', ')}); run npx playwright install chromium firefox webkit`}
            : {playwright};
    } catch {
        return {skip: 'playwright is not installed; run npm install to run the browser-backed root page tests'};
    }
}

function createRootPageFixture({fixed}) {
    const root = mkdtempSync(join(tmpdir(), 'neo-root-page-'));

    mkdirSync(join(root, 'dist/production/src'), {recursive: true});
    mkdirSync(join(root, 'dist/production/apps/portal'), {recursive: true});
    mkdirSync(join(root, 'src'), {recursive: true});

    const loader = "await import('../main.js');\n";

    writeFileSync(join(root, 'dist/production/src/MicroLoader.mjs'), loader);
    writeFileSync(join(root, 'dist/production/main.js'), "const viewport = document.createElement('div');\nviewport.className = 'neo-viewport';\ndocument.body.append(viewport);\n");
    writeFileSync(join(root, 'src/MicroLoader.mjs'), loader);

    const importTarget = fixed
        ? "new URL('../../src/MicroLoader.mjs', document.baseURI).href"
        : "'../../src/MicroLoader.mjs'";

    writeFileSync(join(root, 'index.html'), `<!doctype html><html><head><base href="/dist/production/apps/portal/"></head><body><script type="module">await import(${importTarget});</script></body></html>`);

    return root;
}

const browserAvailability = await playwrightAvailability();

test('root page check passes the fixed generated page in WebKit desktop/iPhone, Chromium and Firefox', {skip: browserAvailability.skip}, async () => {
    const root = createRootPageFixture({fixed: true});

    try {
        const results = await verifyRootPage({rootDir: root, timeoutMs: 15000});

        assert.deepEqual(
            results.map(result => result.name).sort(),
            ['chromium-desktop', 'firefox-desktop', 'webkit-desktop', 'webkit-iphone-15']
        );
        assert.deepEqual(results.filter(result => !result.ok).map(formatPageFailure), []);

        for (const result of results) {
            assert.equal(result.viewportFound, true, result.name);
            const loaderRequests = result.requests.filter(request => ['MicroLoader.mjs', 'main.js'].includes(request.pathname.split('/').pop()));
            assert.ok(loaderRequests.length >= 2, result.name);
            assert.ok(loaderRequests.every(request => request.pathname.startsWith(PRODUCTION_PREFIX) && request.status === 200), result.name);
            assert.ok(result.requests.some(request => request.pathname === `${PRODUCTION_PREFIX}src/MicroLoader.mjs` && request.status === 200), result.name);
            assert.ok(result.requests.some(request => request.pathname === `${PRODUCTION_PREFIX}main.js` && request.status === 200), result.name);
        }
    } finally {
        rmSync(root, {force: true, recursive: true});
    }
});

test('root page check fails the pre-#101 page in WebKit with its requests and keeps Chromium/Firefox green', {skip: browserAvailability.skip}, async () => {
    const root = createRootPageFixture({fixed: false});

    try {
        const results = await verifyRootPage({rootDir: root, timeoutMs: 6000});
        const byName  = Object.fromEntries(results.map(result => [result.name, result]));

        for (const name of ['webkit-desktop', 'webkit-iphone-15']) {
            const result = byName[name];

            assert.equal(result.ok, false, name);
            assert.equal(result.viewportFound, false, name);

            const message = formatPageFailure(result);

            assert.match(message, new RegExp(name));
            assert.ok(message.includes(`missing ${EXPECTED_SELECTOR}`));
            assert.match(message, /200 \/src\/MicroLoader\.mjs/);
            assert.match(message, /404 \/main\.js/);
        }

        assert.equal(byName['chromium-desktop'].ok, true);
        assert.equal(byName['firefox-desktop'].ok, true);
    } finally {
        rmSync(root, {force: true, recursive: true});
    }
});
