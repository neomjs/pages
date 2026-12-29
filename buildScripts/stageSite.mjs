import {spawnSync}                                                        from 'node:child_process';
import {appendFileSync, existsSync, linkSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join, posix, resolve}                                  from 'node:path';
import {fileURLToPath}                                                  from 'node:url';

/**
 * The size GitHub documents as the limit of a published site, in bytes. It counts the files as they are, not the upload.
 * @type {Number}
 */
export const maxBytes = 1e9;

/**
 * @summary Gives every tracked file its one address on the site.
 *
 * A link such as `src` -> `node_modules/neo.mjs/src` gives the files below its target a second address, and a build of
 * the branch publishes both. Here such a file is published at the link's address only. Every other file keeps its path.
 * The upload action leaves `.github` out wherever it stands, so the layout does the same and its numbers are the site's.
 * @param {Object[]} entries The tracked files and links: `{path, size}`, and `{path, target}` for a link
 * @returns {{address: String, path: String, size: Number}[]}
 */
export function layout(entries) {
    const
        links = entries.filter(({target}) => target !== undefined).map(({path, target}) => ({
            path, target: posix.join(posix.dirname(path), target).replace(/\/$/, '')
        })),
        files = entries.filter(({path, target}) => target === undefined && !path.split('/').includes('.github')).map(({path, size}) => {
            const link = links.find(({target}) => path.startsWith(`${target}/`));

            return {address: link ? link.path + path.slice(link.target.length) : path, path, size}
        }),
        taken = new Map();

    files.forEach(({address, path}) => {
        if (taken.has(address)) {
            throw new Error(`${path} and ${taken.get(address)} would both be published at ${address}.`)
        }

        taken.set(address, path)
    });

    return files
}

/**
 * @summary Sums the files up, as a whole and for each top folder, the largest first.
 * @param {{address: String, size: Number}[]} files
 * @returns {{bytes: Number, count: Number, folders: {bytes: Number, count: Number, name: String}[]}}
 */
export function measure(files) {
    const folders = new Map();

    files.forEach(({address, size}) => {
        const
            name   = address.includes('/') ? `${address.split('/')[0]}/` : 'files in the root',
            folder = folders.get(name) ?? {bytes: 0, count: 0, name};

        folder.bytes += size;
        folder.count++;
        folders.set(name, folder)
    });

    return {
        bytes  : files.reduce((sum, {size}) => sum + size, 0),
        count  : files.length,
        folders: [...folders.values()].sort((a, b) => b.bytes - a.bytes)
    }
}

/**
 * @summary Reads the files and links of the checked out commit.
 * @param {String} root
 * @returns {Object[]} See `layout`
 */
function readTree(root) {
    const git = (...args) => {
        const {status, stderr, stdout} = spawnSync('git', args, {cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});

        if (status !== 0) {
            throw new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`)
        }

        return stdout
    };

    return git('ls-tree', '-r', '-l', '-z', 'HEAD').split('\0').filter(Boolean).map(line => {
        const
            [meta, path]         = line.split('\t'),
            [mode, , blob, size] = meta.split(/ +/);

        return mode === '120000' ? {path, target: git('cat-file', '-p', blob)} : {path, size: Number(size)}
    })
}

/**
 * @summary Lays the site out in a folder of its own, for GitHub's `upload-pages-artifact`.
 *
 * Usage: `node buildScripts/stageSite.mjs <folder> [<file list>]`. The files are hard links, so the checkout stays as it
 * is and no byte is copied. A site above the limit ends the run before anything can be uploaded.
 * @param {Object}   [options]
 * @param {String[]} [options.args=process.argv.slice(2)]
 * @param {Object}   [options.env=process.env]
 * @param {Number}   [options.limit=maxBytes]
 * @param {Function} [options.log=console.log]
 * @param {String}   [options.root]                    The repository
 */
export function main({args = process.argv.slice(2), env = process.env, limit = maxBytes, log = console.log, root = fileURLToPath(new URL('..', import.meta.url))} = {}) {
    const [target, list] = args.map(arg => resolve(arg));

    if (!target) {
        throw new Error('Name the folder for the site: node buildScripts/stageSite.mjs <folder> [<file list>]')
    }

    if (existsSync(target)) {
        throw new Error(`${target} exists already. Files of an earlier run would be published with it.`)
    }

    const
        files                   = layout(readTree(root)),
        {bytes, count, folders} = measure(files),
        size                    = value => `${(value / 1e6).toFixed(1)} MB`,
        number                  = value => value.toLocaleString('en-US'),
        report                  = [
            `The site holds ${number(count)} files, each of them once, and ${size(bytes)} of the ${size(limit)} GitHub allows.`,
            '',
            '| Folder | Files | Size |',
            '| --- | ---: | ---: |',
            ...folders.map(({bytes, count, name}) => `| ${name} | ${number(count)} | ${size(bytes)} |`)
        ].join('\n');

    log(report);

    if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${report}\n`)
    }

    if (bytes > limit) {
        throw new Error(`The site is ${size(bytes - limit)} too large, so nothing is published. The table names its largest folders.`)
    }

    new Set(files.map(({address}) => dirname(address))).forEach(folder => mkdirSync(join(target, folder), {recursive: true}));
    files.forEach(({address, path}) => linkSync(join(root, path), join(target, address)));

    if (list) {
        writeFileSync(list, files.map(({address, size}) => `${size}\t${address}\n`).sort().join(''))
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main()
}
