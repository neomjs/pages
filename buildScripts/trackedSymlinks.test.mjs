import assert          from 'node:assert/strict';
import {spawnSync}     from 'node:child_process';
import {existsSync}    from 'node:fs';
import {resolve}       from 'node:path';
import {fileURLToPath} from 'node:url';
import test            from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * @summary Lists the repository's tracked symlinks by path.
 * @returns {String[]}
 */
function trackedSymlinks() {
    const {stdout} = spawnSync('git', ['ls-files', '-s'], {cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});

    return stdout.split('\n').filter(line => line.startsWith('120000 ')).map(line => line.split('\t')[1]);
}

// The Pages build archives this tree with `tar --dereference`: one link whose target is gone fails the upload, and no deploy starts.
test('every tracked symlink resolves', () => {
    const links = trackedSymlinks();

    assert.ok(links.includes('src'), 'the route links are tracked symlinks');
    assert.deepEqual(links.filter(link => !existsSync(resolve(root, link))), []);
});
