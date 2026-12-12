import assert          from 'node:assert/strict';
import {spawnSync}     from 'node:child_process';
import {posix}         from 'node:path';
import {fileURLToPath} from 'node:url';
import test            from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * @summary Runs git in the repository and returns its output.
 * @param {...String} args
 * @returns {String}
 */
function git(...args) {
    const {status, stdout, stderr} = spawnSync('git', args, {cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});

    assert.equal(status, 0, stderr);
    return stdout
}

/**
 * @summary The links whose target the index does not hold. A target counts when a tracked path is the target itself
 * or lies below it; a link's target resolves against the link's own folder.
 * @param {String[]} paths Every tracked path, links included.
 * @param {{path: String, target: String}[]} links The tracked links and the targets their blobs hold.
 * @returns {String[]} `<link> -> <target>` per link that points outside the index.
 */
export function untrackedTargets(paths, links) {
    return links.filter(({path, target}) => {
        const resolved = posix.normalize(posix.join(posix.dirname(path), target)).replace(/\/$/, '');

        return !paths.some(p => p === resolved || p.startsWith(resolved + '/'))
    }).map(({path, target}) => `${path} -> ${target}`)
}

// The Pages build archives the tracked tree with `tar --dereference`: one link whose target is not tracked fails the
// upload, and no deploy starts. A target left on disk after `git rm --cached` passes a working-tree check, so this one
// reads the index.
test('every tracked symlink points at a tracked path', () => {
    const entries = git('ls-files', '-s').split('\n').filter(Boolean).map(line => {
        const [meta, path] = line.split('\t'),
              [mode, blob] = meta.split(' ');

        return {mode, blob, path}
    });
    const links = entries.filter(entry => entry.mode === '120000')
        .map(({blob, path}) => ({path, target: git('cat-file', '-p', blob)}));

    assert.ok(links.some(link => link.path === 'src'), 'the route links are tracked symlinks');
    assert.deepEqual(untrackedTargets(entries.map(entry => entry.path), links), []);
});

test('a target outside the index is reported, wherever the disk stands', () => {
    const paths = ['node_modules/neo.mjs/src/Neo.mjs', 'node_modules/neo.mjs/node_modules/mermaid/package.json', 'src', 'node_modules/mermaid', 'docs'];

    assert.deepEqual(untrackedTargets(paths, [
        {path: 'src',                 target: './node_modules/neo.mjs/src/'},
        {path: 'node_modules/mermaid', target: './neo.mjs/node_modules/mermaid'},
        {path: 'docs',                target: './node_modules/neo.mjs/docs/'},
        {path: 'test',                target: './node_modules/neo.mjs/test'}
    ]), ['docs -> ./node_modules/neo.mjs/docs/', 'test -> ./node_modules/neo.mjs/test']);
});
