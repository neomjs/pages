import assert                                                                      from 'node:assert/strict';
import {spawnSync}                                                                 from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                                    from 'node:os';
import {dirname, join}                                                             from 'node:path';
import test                                                                        from 'node:test';
import {layout, main, measure}                                                     from './stageSite.mjs';

/**
 * @summary Runs `callback` in a small repository that is linked like this one: a root folder and a package both stand for
 * folders inside `node_modules/neo.mjs`.
 * @param {Function} callback Receives the repository's folder and a function that lays its site out and returns the log
 */
function withSite(callback) {
    const
        root  = mkdtempSync(join(tmpdir(), 'stage-site-')),
        // a hook's GIT_DIR would reach into the repository
        env   = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
        git   = (...args) => assert.equal(spawnSync('git', args, {cwd: root, env}).status, 0, `git ${args[0]}`),
        files = {
            '.github/workflows/deploy.yml'                      : 'on: push',
            '.nojekyll'                                         : '',
            'index.html'                                        : 'start',
            'node_modules/neo.mjs/.neo-source-revision.json'    : '{}',
            'node_modules/neo.mjs/node_modules/mermaid/dist/m.js': 'mermaid',
            'node_modules/neo.mjs/package.json'                 : '{"name": "neo.mjs"}',
            'node_modules/neo.mjs/src/core/Base.mjs'            : 'base',
            'node_modules/neo.mjs/src/Neo.mjs'                  : 'neo'
        };

    try {
        Object.entries(files).forEach(([path, content]) => {
            mkdirSync(join(root, dirname(path)), {recursive: true});
            writeFileSync(join(root, path), content)
        });
        symlinkSync('./node_modules/neo.mjs/src/', join(root, 'src'));
        symlinkSync('./neo.mjs/node_modules/mermaid', join(root, 'node_modules/mermaid'));
        git('init', '--quiet');
        git('add', '--all', '--force');
        git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--message', 'the site');
        // what a checkout may hold besides the commit
        writeFileSync(join(root, 'left-over.txt'), 'not tracked');

        callback(root, options => {
            const lines = [];

            main({args: [join(root, '_site'), join(root, 'files.txt')], env: {}, log: line => lines.push(line), root, ...options});
            return lines.join('\n')
        })
    } finally {
        rmSync(root, {force: true, recursive: true})
    }
}

test('a file below a link\'s target is published at the link\'s address only', () => {
    assert.deepEqual(layout([
        {path: 'index.html', size: 5},
        {path: 'node_modules/mermaid', target: './neo.mjs/node_modules/mermaid'},
        {path: 'node_modules/neo.mjs/node_modules/mermaid/dist/m.js', size: 7},
        {path: 'node_modules/neo.mjs/package.json', size: 2},
        {path: 'node_modules/neo.mjs/src/Neo.mjs', size: 3},
        {path: 'node_modules/neo.mjs/srcOther/a.mjs', size: 1},
        {path: 'src', target: './node_modules/neo.mjs/src/'}
    ]).map(({address, path}) => [path, address]), [
        ['index.html',                                          'index.html'],
        ['node_modules/neo.mjs/node_modules/mermaid/dist/m.js', 'node_modules/mermaid/dist/m.js'],
        ['node_modules/neo.mjs/package.json',                   'node_modules/neo.mjs/package.json'],
        ['node_modules/neo.mjs/src/Neo.mjs',                    'src/Neo.mjs'],
        ['node_modules/neo.mjs/srcOther/a.mjs',                 'node_modules/neo.mjs/srcOther/a.mjs']
    ])
});

test('two files for one address are refused', () => {
    assert.throws(() => layout([
        {path: 'a/x', size: 1},
        {path: 'b/x', size: 1},
        {path: 'c', target: 'a'},
        {path: 'c/x', size: 1}
    ]), /c\/x and a\/x would both be published at c\/x/)
});

test('the sizes are summed for each top folder, the largest first', () => {
    assert.deepEqual(measure([
        {address: 'index.html', size: 5}, {address: 'src/a', size: 10}, {address: 'src/core/b', size: 20}, {address: 'dist/c', size: 100}
    ]), {bytes: 135, count: 4, folders: [
        {bytes: 100, count: 1, name: 'dist/'}, {bytes: 30, count: 2, name: 'src/'}, {bytes: 5, count: 1, name: 'files in the root'}
    ]})
});

test('the folder holds the committed files once, as files, and the checkout keeps its own', () => {
    withSite((root, stage) => {
        const log = stage(), site = join(root, '_site'), entries = readdirSync(site, {recursive: true, withFileTypes: true});

        assert.deepEqual(entries.filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name).slice(site.length + 1)).sort(), [
            '.nojekyll',
            'index.html',
            'node_modules/mermaid/dist/m.js',
            'node_modules/neo.mjs/.neo-source-revision.json',
            'node_modules/neo.mjs/package.json',
            'src/Neo.mjs',
            'src/core/Base.mjs'
        ]);
        assert.ok(entries.every(entry => !entry.isSymbolicLink()));
        assert.equal(readFileSync(join(site, 'src/core/Base.mjs'), 'utf8'), 'base');
        assert.equal(readFileSync(join(root, 'node_modules/neo.mjs/src/core/Base.mjs'), 'utf8'), 'base');
        assert.match(log, /^The site holds 7 files, each of them once, and 0\.0 MB of the 1000\.0 MB GitHub allows\./);
        assert.deepEqual(readFileSync(join(root, 'files.txt'), 'utf8').split('\n').filter(line => line.endsWith('Neo.mjs')), ['3\tsrc/Neo.mjs'])
    })
});

test('a site above the limit names its folders and lays nothing out', () => {
    withSite((root, stage) => {
        const lines = [];

        assert.throws(() => stage({limit: 10, log: line => lines.push(line)}), /too large, so nothing is published/);
        assert.match(lines.join('\n'), /\| src\/ \| 2 \|/);
        assert.ok(!existsSync(join(root, '_site')))
    })
});

test('a folder that exists already is refused', () => {
    withSite((root, stage) => {
        mkdirSync(join(root, '_site'));
        assert.throws(() => stage(), /exists already/)
    })
});
