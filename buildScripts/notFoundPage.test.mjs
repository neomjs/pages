import assert         from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test           from 'node:test';
import vm             from 'node:vm';

const html    = readFileSync(new URL('../404.html', import.meta.url), 'utf8'),
      scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(([, source]) => source);

/**
 * @summary Runs the page's own inline script for one address and returns what it wrote. The stand-in document knows only
 * the two elements the page declares, so a write anywhere else throws.
 * @param {String} pathname
 * @param {String} [search='']
 * @returns {{hidden: Boolean, href: String|undefined, text: String}}
 */
function open(pathname, search = '') {
    const line     = {hidden: true},
          link     = {textContent: ''},
          elements = {'pull-request': line, 'pull-request-link': link};

    vm.runInNewContext(scripts[0], {
        document: {getElementById: id => elements[id]},
        location: {href: `https://neomjs.com${pathname}${search}`, pathname, search}
    });

    return {hidden: line.hidden, href: link.href, text: link.textContent}
}

const UNTOUCHED = {hidden: true, href: undefined, text: ''};

test('a merge address links its pull request', () => {
    assert.deepEqual(open('/badges/someone-1/neo-24796/'), {
        hidden: false,
        href  : 'https://github.com/neomjs/neo/pull/24796',
        text  : 'neomjs/neo pull request #24796'
    });

    assert.equal(open('/badges/someone-1/neo-24796').href,               'https://github.com/neomjs/neo/pull/24796');
    assert.equal(open('/badges/some-one-2-34/neo-agent-skills-7/').href, 'https://github.com/neomjs/neo-agent-skills/pull/7');
    assert.equal(open('/badges/someone-1/neo.mjs-12/').href,             'https://github.com/neomjs/neo.mjs/pull/12');
});

test('any other address leaves the page as it is', () => {
    for (const pathname of [
        '/',
        '/no-such-page',
        '/badges/',
        '/badges/someone-1/',
        '/badges/someone-1/card.svg',
        '/badges/someone/neo-24796/',
        '/badges/someone-1/neo/',
        '/badges/someone-1/neo-0/',
        '/badges/someone-1/neo-24796x/',
        '/badges/someone-1/neo-24796/more/',
        '/badges/someone-1/Neo-24796/',
        '/badges/someone-1/.github-3/',
        '/badges/someone-1/a..b-3/',
        '/badges/someone-1/neo%2F..%2Fevil-3/',
        '/badges/someone-1/<img src=x onerror=alert(1)>-3/',
        '/badges/someone-1/%3Cscript%3E-3/',
        '/elsewhere/badges/someone-1/neo-24796/',
        '//evil.example/badges/someone-1/neo-24796/'
    ]) {
        assert.deepEqual(open(pathname), UNTOUCHED, pathname)
    }
});

test('a query string is never read', () => {
    assert.deepEqual(open('/badges/', '?next=/badges/someone-1/neo-24796/'), UNTOUCHED);
    assert.deepEqual(open('/badges/someone-1/neo-24796/', '?title=forged'), open('/badges/someone-1/neo-24796/'));
});

test('the page loads nothing from outside its file and reads completely without the script', () => {
    const still = html.replace(/<script\b[\s\S]*?<\/script>/gi, '');

    assert.equal(scripts.length, 1);
    assert.doesNotMatch(html, /<(?:base|embed|iframe|img|link|object)\b|\bsrc(?:set)?\s*=|@import|url\(/i);
    assert.doesNotMatch(scripts[0], /innerHTML|outerHTML|insertAdjacentHTML|document\.write|fetch|import/);

    assert.match(still, /This address has no page\./);
    assert.match(still, /is written within a few hours of the merge/);
    assert.match(still, /<a href="https:\/\/neomjs\.com">/);
    assert.match(still, /<a href="https:\/\/github\.com\/neomjs\/neo">/);
    assert.match(still, /<p id="pull-request" hidden>/);
});
