/**
 * @module buildScripts.enhanceSeo
 * @summary Copies production Portal entry, sitemap (`sitemap.xml`, `sitemap-core.xml`, `sitemap-discussions.xml`,
 * `sitemap-archive.xml`), and LLM context (`llms.txt`, `llms-full.txt`, `llms-all.txt`) artifacts to the site root,
 * ensures root `index.html` carries a single `<base href="/dist/production/apps/portal/">` tag plus the pre-boot
 * Service Worker cache-upgrade guard (`#101`), and preserves `routerMode: 'pathname'`, `routerIgnorePaths`, and
 * omitted `routerBasePath` in the production Portal `neo-config.json` (`#154`, `#211`, `neomjs/neo#22229`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE_TAG         = '<base href="/dist/production/apps/portal/">';
export const MICRO_LOADER_TAG = '<script src="../../src/MicroLoader.mjs" type="module"></script>';

const BASE_TAG_REGEX = /<base\b[^>]*>/gi;
const HEAD_BLOCK_REGEX = /(<head\b[^>]*>)([\s\S]*?)(<\/head>)/i;

const requiredFilesToCopy = [
    'index.html',
    'llms.txt',
    'robots.txt',
    'sitemap.xml'
];

const optionalFilesToCopy = [
    'llms-full.txt',
    'llms-all.txt',
    'sitemap-core.xml',
    'sitemap-discussions.xml',
    'sitemap-archive.xml'
];

/**
 * @summary Builds the inline pre-boot Service Worker cache-upgrade guard that evicts stale `neo-runtime-*` caches
 * before dynamically importing `MicroLoader.mjs` via an absolute `<base>`-resolved URL (`#101`).
 * @param {String} neoVersion Installed `Neo.config.version` string (e.g. `'14.2.0'`).
 * @returns {String}
 */
export function buildSwBootGuardScript(neoVersion) {
    if (!neoVersion) {
        throw new Error('Neo.config.version must be a non-empty string.');
    }

    // The loader's address is absolute against <base>: WebKit resolves an inline module's import() against the
    // document's own address instead, which loaded /src/MicroLoader.mjs and left the page blank (#101)
    return `<script type="module">
const expectedCache = ${JSON.stringify(`neo-runtime-${neoVersion}`)};
if ('serviceWorker' in navigator && 'caches' in window) {
    try {
        const keys = await caches.keys();
        if (keys.some(k => k.startsWith('neo-runtime-') && k !== expectedCache)) {
            const reg = await navigator.serviceWorker.getRegistration(new URL('../../', document.baseURI).href);
            if (reg) {
                await reg.update();
                const sw = reg.installing || reg.waiting;
                if (sw && sw.state !== 'activated' && sw.state !== 'redundant') {
                    await new Promise(resolve => {
                        const timer = setTimeout(resolve, 5000);
                        sw.addEventListener('statechange', () => {
                            if (sw.state === 'activated' || sw.state === 'redundant') {
                                clearTimeout(timer);
                                resolve();
                            }
                        });
                    });
                }
            }
            for (const k of await caches.keys()) {
                if (k.startsWith('neo-runtime-') && k !== expectedCache) {
                    await caches.delete(k);
                }
            }
        }
    } catch {}
}
await import(new URL('../../src/MicroLoader.mjs', document.baseURI).href);
</script>`;
}

/**
 * @summary Replaces the production `MicroLoader.mjs` tag with the pre-boot SW cache guard and ensures exactly one
 * root-anchored `<base href="/dist/production/apps/portal/">` tag without injecting any inline click listener (`#211`).
 * @param {String} indexContent Production Portal `index.html` source.
 * @param {String} neoVersion   Installed `Neo.config.version` string.
 * @returns {{html: String, baseAction: 'preserved'|'normalized'|'injected'}}
 */
export function transformPortalIndexHtml(indexContent, neoVersion) {
    if (!indexContent.includes(MICRO_LOADER_TAG)) {
        throw new Error('MicroLoader.mjs script tag not found in index.html.');
    }

    let html = indexContent.replace(MICRO_LOADER_TAG, buildSwBootGuardScript(neoVersion));
    const headMatch = html.match(HEAD_BLOCK_REGEX);

    if (!headMatch) {
        throw new Error('<head> tag not found in index.html. Could not verify <base> tag.');
    }

    const [fullHead, headOpen, headInner, headClose] = headMatch;
    const existingBases = headInner.match(BASE_TAG_REGEX);
    let nextHeadInner = headInner;
    let baseAction;

    if (existingBases?.length === 1 && existingBases[0] === BASE_TAG) {
        baseAction = 'preserved';
    } else if (existingBases?.length >= 1) {
        let replaced = false;
        nextHeadInner = headInner.replace(BASE_TAG_REGEX, () => {
            if (replaced) {
                return '';
            }
            replaced = true;
            return BASE_TAG;
        });
        baseAction = 'normalized';
    } else {
        nextHeadInner = `\n    ${BASE_TAG}${headInner}`;
        baseAction = 'injected';
    }

    if (nextHeadInner !== headInner) {
        html = html.replace(fullHead, `${headOpen}${nextHeadInner}${headClose}`);
    }

    return { html, baseAction };
}

/**
 * @summary Ensures production Portal `neo-config.json` keeps `routerMode: 'pathname'`, preserves `routerIgnorePaths`,
 * and omits `routerBasePath` so `DomEvents#resolveRouterBasePath()` resolves `''` at root `/` and
 * `'/dist/production/apps/portal'` on sub-path mounts (`neomjs/neo#22229`).
 * @param {Object} portalConfig Parsed `neo-config.json` object.
 * @returns {{config: Object, changed: Boolean}}
 */
export function normalizePortalConfig(portalConfig) {
    const config = { ...portalConfig };
    let changed = false;

    if (config.routerMode !== 'pathname') {
        config.routerMode = 'pathname';
        changed = true;
    }

    if (Object.hasOwn(config, 'routerBasePath')) {
        delete config.routerBasePath;
        changed = true;
    }

    return { config, changed };
}

/**
 * @summary Copies root SEO/LLM files, transforms root `index.html`, verifies production Portal `neo-config.json`,
 * and stages generated files for deployment.
 * @param {Object}  [options]
 * @param {String}  [options.rootDir=resolve('.')] Repository root directory.
 * @param {Boolean} [options.stage=true]           Whether to stage updated files via `git add --sparse`.
 * @returns {Promise<{copiedFiles: String[], baseAction: String, portalConfigChanged: Boolean}>}
 */
export async function enhanceSeo({ rootDir = resolve('.'), stage = true } = {}) {
    console.log('Starting SEO enhancement process...');

    const sourceDir = resolve(rootDir, 'node_modules/neo.mjs/dist/production/apps/portal');
    const destDir   = resolve(rootDir);

    const copiedFiles = [];

    // 1. Copy files
    console.log('Step 1: Copying files to root...');
    for (const file of requiredFilesToCopy) {
        const sourceFile = resolve(sourceDir, file);
        const destFile = resolve(destDir, file);
        console.log(`  Copying ${sourceFile} to ${destFile}`);
        await copyFile(sourceFile, destFile);
        copiedFiles.push(file);
    }

    for (const file of optionalFilesToCopy) {
        const sourceFile = resolve(sourceDir, file);
        if (!existsSync(sourceFile)) {
            continue;
        }
        const destFile = resolve(destDir, file);
        console.log(`  Copying ${sourceFile} to ${destFile}`);
        await copyFile(sourceFile, destFile);
        copiedFiles.push(file);
    }
    console.log('Step 1: Completed');

    // 2. Inject pre-boot SW cache-upgrade guard and ensure single <base> tag in index.html
    console.log('Step 2: Updating index.html with pre-boot SW upgrade guard and verifying <base> tag...');
    const indexPath    = resolve(destDir, 'index.html');
    const indexContent = await readFile(indexPath, 'utf-8');

    const defaultConfig = await readFile(resolve(destDir, 'node_modules/neo.mjs/src/DefaultConfig.mjs'), 'utf-8');
    const neoVersion    = defaultConfig.match(/version\s*:\s*'([^']+)'/)?.[1];
    if (!neoVersion) {
        throw new Error('Neo.config.version not found in node_modules/neo.mjs/src/DefaultConfig.mjs.');
    }

    const { html, baseAction } = transformPortalIndexHtml(indexContent, neoVersion);
    console.log(`  <base> tag ${baseAction}.`);
    await writeFile(indexPath, html);

    const portalConfigRelPath = 'node_modules/neo.mjs/dist/production/apps/portal/neo-config.json';
    const portalConfigPath    = resolve(destDir, portalConfigRelPath);
    const portalConfig        = JSON.parse(await readFile(portalConfigPath, 'utf-8'));
    const { config: nextPortalConfig, changed: portalConfigChanged } = normalizePortalConfig(portalConfig);

    if (portalConfigChanged) {
        await writeFile(portalConfigPath, JSON.stringify(nextPortalConfig));
        console.log('  Production Portal neo-config.json normalized (routerMode: "pathname", omitted routerBasePath).');
    } else {
        console.log('  Production Portal neo-config.json already matches pathname + omitted routerBasePath contract.');
    }
    console.log('Step 2: Completed');

    // 3. Stage the root files (and production Portal config if updated), which the deploy commits. --sparse stages them in a sparse clone too.
    if (stage) {
        console.log('Step 3: Staging the root files...');
        const filesToStage  = portalConfigChanged ? [...copiedFiles, portalConfigRelPath] : copiedFiles;
        const gitAddProcess = spawnSync('git', ['add', '--sparse', ...filesToStage], { cwd: destDir });
        if (gitAddProcess.status !== 0) {
            const stderr = gitAddProcess.stderr?.toString()?.trim();
            throw new Error(`'git add' failed with exit code ${gitAddProcess.status}${stderr ? `: ${stderr}` : ''}`);
        }
        console.log('Step 3: Completed');
    }

    console.log('SEO enhancement process completed.');
    return { copiedFiles, baseAction, portalConfigChanged };
}

const entryArg = process.argv[1] ? resolve(process.argv[1]) : null;
const isDirectRun = Boolean(entryArg && existsSync(entryArg)) &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryArg);

if (isDirectRun) {
    enhanceSeo().catch(error => {
        console.error(`  Error: ${error.message}`);
        process.exit(1);
    });
}
