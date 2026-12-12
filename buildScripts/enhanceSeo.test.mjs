import assert          from 'node:assert/strict';
import {readFileSync}  from 'node:fs';
import {resolve}       from 'node:path';
import test            from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    BASE_TAG,
    MICRO_LOADER_TAG,
    normalizePortalConfig,
    transformPortalIndexHtml
} from './enhanceSeo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('transformPortalIndexHtml preserves built <base>, injects swBootGuardScript, and omits navFixScript', () => {
    const builtHtml = `<!doctype html><html><head>${BASE_TAG}<title>Neo.mjs</title></head><body>${MICRO_LOADER_TAG}</body></html>`;
    const { html, baseAction } = transformPortalIndexHtml(builtHtml, '14.2.0');

    assert.equal(baseAction, 'preserved');
    assert.deepEqual(html.match(/<base\b[^>]*>/gi), [BASE_TAG]);
    assert.ok(html.includes('const expectedCache = "neo-runtime-14.2.0";'));
    assert.ok(html.includes("await import(new URL('../../src/MicroLoader.mjs', document.baseURI).href);"));
    assert.equal(html.includes(MICRO_LOADER_TAG), false);
    assert.equal(html.includes("document.addEventListener('click'"), false);
});

test('transformPortalIndexHtml injects <base> once when absent and deduplicates existing <base> tags', () => {
    const noBaseHtml = `<!doctype html><html><head><title>Neo.mjs</title></head><body>${MICRO_LOADER_TAG}</body></html>`;
    const injected   = transformPortalIndexHtml(noBaseHtml, '14.2.0');

    assert.equal(injected.baseAction, 'injected');
    assert.deepEqual(injected.html.match(/<base\b[^>]*>/gi), [BASE_TAG]);

    const dupBaseHtml = `<!doctype html><html><head><base href="/old/">${BASE_TAG}</head><body>${MICRO_LOADER_TAG}</body></html>`;
    const normalized  = transformPortalIndexHtml(dupBaseHtml, '14.2.0');

    assert.equal(normalized.baseAction, 'normalized');
    assert.deepEqual(normalized.html.match(/<base\b[^>]*>/gi), [BASE_TAG]);
});

test('transformPortalIndexHtml fails closed when MicroLoader.mjs or <head> is missing', () => {
    assert.throws(
        () => transformPortalIndexHtml('<!doctype html><html><head></head><body></body></html>', '14.2.0'),
        /MicroLoader\.mjs script tag not found/
    );
    assert.throws(
        () => transformPortalIndexHtml(`<!doctype html><html><body>${MICRO_LOADER_TAG}</body></html>`, '14.2.0'),
        /<head> tag not found/
    );
});

test('normalizePortalConfig preserves pathname + routerIgnorePaths and keeps routerBasePath omitted (#22229)', () => {
    const cleanInput = {
        routerMode       : 'pathname',
        routerIgnorePaths: ['^/docs/', '^/badges(?:/|$)']
    };
    const unchanged = normalizePortalConfig(cleanInput);

    assert.equal(unchanged.changed, false);
    assert.deepEqual(unchanged.config, cleanInput);
    assert.equal(Object.hasOwn(unchanged.config, 'routerBasePath'), false);

    const legacyInput = {
        routerMode       : 'hash',
        routerBasePath   : '/dist/production/apps/portal',
        routerIgnorePaths: ['^/docs/']
    };
    const normalized = normalizePortalConfig(legacyInput);

    assert.equal(normalized.changed, true);
    assert.equal(normalized.config.routerMode, 'pathname');
    assert.equal(Object.hasOwn(normalized.config, 'routerBasePath'), false);
    assert.deepEqual(normalized.config.routerIgnorePaths, ['^/docs/']);

    const explicitEmpty = normalizePortalConfig({ routerMode: 'pathname', routerBasePath: '' });
    assert.equal(explicitEmpty.changed, true);
    assert.equal(Object.hasOwn(explicitEmpty.config, 'routerBasePath'), false);
});

test('generated root index.html has swBootGuardScript, one <base>, and no inline click listener', () => {
    const rootHtml = readFileSync(resolve(root, 'index.html'), 'utf-8');

    assert.deepEqual(rootHtml.match(/<base\b[^>]*>/gi), [BASE_TAG]);
    assert.ok(rootHtml.includes('const expectedCache = "neo-runtime-'));
    assert.ok(rootHtml.includes("await import(new URL('../../src/MicroLoader.mjs', document.baseURI).href);"));
    assert.equal(rootHtml.includes("document.addEventListener('click'"), false);
});
