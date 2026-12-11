import {spawnSync}      from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {fileURLToPath}  from 'node:url';

/**
 * The workflow GitHub generates for a Pages site that is built from a branch.
 * @type {String}
 */
const deployWorkflow = 'pages-build-deployment';

/**
 * How many failed deploys of one commit get a new build before the job ends red. At two checks an hour that is twelve hours.
 * @type {Number}
 */
const maxAttempts = 24;

/**
 * @summary Decides what the newest deploy of `main` needs: nothing, patience, a new build, or a person.
 *
 * GitHub's Pages service sometimes stays in `syncing_files` until `actions/deploy-pages` cancels the deployment at
 * ten minutes (neomjs/pages#275), and the branch build never tries again. So a failed `deploy` job gets a new build,
 * until `maxAttempts` deploys of that commit have failed. A failed `build` job gets none: the same tree fails the
 * same way, and only a commit changes that.
 * @param {Object}   options
 * @param {Object[]} options.runs                      The deploy runs, newest first: `{attempt, conclusion, headSha, status}`
 * @param {String[]} options.failedJobs                The failed job names of the newest run
 * @param {Number}   [options.maxAttempts=maxAttempts]
 * @returns {{action: String, attempts: Number}} `action`: `idle`, `wait`, `live`, `retry`, `build-failed` or `gave-up`
 */
export function decide({runs, failedJobs, maxAttempts: cap = maxAttempts}) {
    const [newest] = runs;

    if (!newest) {
        return {action: 'idle', attempts: 0};
    }

    if (newest.status !== 'completed') {
        return {action: 'wait', attempts: 0};
    }

    if (newest.conclusion === 'success') {
        return {action: 'live', attempts: 0};
    }

    let attempts = 0;

    // A re-run raises one run's attempt; a requested build starts a new run. Both are deploys of the same commit.
    for (const run of runs) {
        if (run.headSha !== newest.headSha || run.status !== 'completed' || run.conclusion === 'success') {
            break;
        }

        attempts += run.attempt;
    }

    if (failedJobs.includes('build')) {
        return {action: 'build-failed', attempts};
    }

    return {action: attempts >= cap ? 'gave-up' : 'retry', attempts};
}

/**
 * @summary Runs the GitHub CLI and returns what it printed.
 * @param {String[]} args
 * @returns {String}
 */
function gh(args) {
    const {status, stderr, stdout} = spawnSync('gh', args, {encoding: 'utf8'});

    if (status !== 0) {
        throw new Error(`gh ${args.join(' ')} failed: ${stderr.trim()}`);
    }

    return stdout;
}

/**
 * @summary Reads the deploy runs of `main`, and asks GitHub for a new Pages build when `decide` says `retry`.
 *
 * `--dry-run` reports the decision and asks for nothing. The process exits 1 when a person is needed.
 */
function main() {
    const
        dryRun     = process.argv.includes('--dry-run'),
        repository = process.env.GITHUB_REPOSITORY || 'neomjs/pages',
        runs       = JSON.parse(gh([
            'run', 'list', '--repo', repository, '--workflow', deployWorkflow, '--branch', 'main',
            '--limit', String(maxAttempts + 1), '--json', 'attempt,conclusion,databaseId,headSha,status'
        ])),
        [newest]   = runs,
        failed     = newest?.status === 'completed' && newest.conclusion !== 'success',
        failedJobs = failed ? JSON.parse(gh([
            'run', 'view', String(newest.databaseId), '--repo', repository,
            '--json', 'jobs', '--jq', '[.jobs[] | select(.conclusion == "failure") | .name]'
        ])) : [],
        {action, attempts} = decide({failedJobs, runs}),
        commit     = newest?.headSha.slice(0, 10),
        messages   = {
            'build-failed': `The build of ${commit} failed, and a new build of the same tree fails the same way. It needs a commit.`,
            'gave-up'     : `${attempts} deploys of ${commit} failed. neomjs.com does not serve main, and no further build is requested.`,
            idle          : 'There is no deploy run of main.',
            live          : `The newest deploy, of ${commit}, succeeded.`,
            retry         : `${attempts} deploy(s) of ${commit} failed. ${dryRun ? 'A new build would be requested.' : 'A new build is requested.'}`,
            wait          : `A deploy of ${commit} is running.`
        },
        needsPerson = action === 'build-failed' || action === 'gave-up';

    if (action === 'retry' && !dryRun) {
        gh(['api', '--method', 'POST', `repos/${repository}/pages/builds`, '--silent']);
    }

    console.log(needsPerson ? `::error::${messages[action]}` : messages[action]);

    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${messages[action]}\n`);
    }

    process.exitCode = needsPerson ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main();
}
