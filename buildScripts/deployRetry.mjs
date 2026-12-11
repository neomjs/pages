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
 * How many deploy runs of the head commit are read for the count: far above `maxAttempts`, so cancelled or skipped
 * runs cannot push a failed deploy out of the window.
 * @type {Number}
 */
const historyLimit = 1000;

/**
 * @summary Tells whether a deploy run's `deploy` job failed after its `build` job succeeded.
 *
 * That pair is the stall neomjs/pages#275 retries. A cancelled, skipped or unfinished job is no evidence of it.
 * @param {Object} jobs The run's job conclusions by job name
 * @returns {Boolean}
 */
export function isFailedDeploy(jobs) {
    return jobs.build === 'success' && jobs.deploy === 'failure';
}

/**
 * @summary Decides what the newest deploy of the Pages source branch needs: nothing, patience, a new build, or a person.
 *
 * GitHub's Pages service sometimes stays in `syncing_files` until `actions/deploy-pages` cancels the deployment at
 * ten minutes (neomjs/pages#275), and the branch build never tries again. So a failed deploy (`isFailedDeploy`) of the
 * branch head gets a new build, until `maxAttempts` runs of that commit have failed that way. A failed or timed-out
 * `build` gets none: the same tree fails the same way, and only a commit changes that. A run that ended any other way
 * (cancelled, skipped, no jobs) is no evidence of the stall: it is neither retried nor counted.
 *
 * The Pages API builds the head of the source branch, so a newest run of an older commit is stale and gets no request.
 * @param {Object}   options
 * @param {String}   options.head                      The head commit of the Pages source branch
 * @param {Function} options.jobsOf                    Returns a run's job conclusions by job name
 * @param {Number}   [options.maxAttempts=maxAttempts]
 * @param {Object[]} options.runs                      The deploy runs of the source branch, newest first: `{conclusion, headSha, status}`
 * @returns {{action: String, attempts: Number}} `action`: `idle`, `stale`, `wait`, `live`, `other`, `retry`, `build-failed` or `gave-up`
 */
export function decide({head, jobsOf, maxAttempts: cap = maxAttempts, runs}) {
    const [newest] = runs;

    if (!newest) {
        return {action: 'idle', attempts: 0};
    }

    if (newest.headSha !== head) {
        return {action: 'stale', attempts: 0};
    }

    if (newest.status !== 'completed') {
        return {action: 'wait', attempts: 0};
    }

    if (newest.conclusion === 'success') {
        return {action: 'live', attempts: 0};
    }

    const jobs = jobsOf(newest);

    if (jobs.build === 'failure' || jobs.build === 'timed_out') {
        return {action: 'build-failed', attempts: 0};
    }

    if (!isFailedDeploy(jobs)) {
        return {action: 'other', attempts: 0};
    }

    let attempts = 1;

    // Every requested build is a run of its own. A success or another commit ends the count, and a run that ended any
    // other way than in a failed deploy is passed over.
    for (const run of runs.slice(1)) {
        if (run.headSha !== head || run.conclusion === 'success') {
            break;
        }

        if (run.status === 'completed' && isFailedDeploy(jobsOf(run))) {
            attempts++;
        }
    }

    return {action: attempts >= cap ? 'gave-up' : 'retry', attempts};
}

/**
 * @summary Runs the GitHub CLI and returns what it printed.
 * @param {String[]} args
 * @returns {String}
 */
function ghCli(args) {
    const {status, stderr, stdout} = spawnSync('gh', args, {encoding: 'utf8'});

    if (status !== 0) {
        throw new Error(`gh ${args.join(' ')} failed: ${stderr.trim()}`);
    }

    return stdout;
}

/**
 * @summary Reads the Pages source head and its deploy runs, and asks GitHub for a new Pages build when `decide` says `retry`.
 *
 * `--dry-run` reports the decision and asks for nothing.
 * @param {Object}   [options]
 * @param {String[]} [options.argv=process.argv]
 * @param {Object}   [options.env=process.env]
 * @param {Function} [options.gh]                 Takes the `gh` arguments and returns what `gh` printed
 * @param {Function} [options.log=console.log]
 * @returns {Number} The exit code: 1 when a person is needed
 */
export function main({argv = process.argv, env = process.env, gh = ghCli, log = console.log} = {}) {
    const
        dryRun     = argv.includes('--dry-run'),
        repository = env.GITHUB_REPOSITORY || 'neomjs/pages',
        branch     = gh(['api', `repos/${repository}/pages`, '--jq', '.source.branch']).trim(),
        head       = gh(['api', `repos/${repository}/commits/${branch}`, '--jq', '.sha']).trim(),
        listRuns   = filter => JSON.parse(gh([
            'run', 'list', '--repo', repository, '--workflow', deployWorkflow, ...filter,
            '--json', 'conclusion,databaseId,headSha,status'
        ])),
        [newest]   = listRuns(['--branch', branch, '--limit', '1']),
        // The newest run decides staleness; the count reads every run of the head, newest first.
        runs       = newest?.headSha === head ? listRuns(['--commit', head, '--limit', String(historyLimit)]) : newest ? [newest] : [],
        jobsOf     = ({databaseId}) => Object.fromEntries(JSON.parse(gh([
            'run', 'view', String(databaseId), '--repo', repository,
            '--json', 'jobs', '--jq', '[.jobs[] | [.name, .conclusion]]'
        ]))),
        {action, attempts} = decide({head, jobsOf, runs}),
        commit     = newest?.headSha.slice(0, 10),
        messages   = {
            'build-failed': `The build of ${commit} failed, and a new build of the same tree fails the same way. It needs a commit.`,
            'gave-up'     : `${attempts} deploys of ${commit} failed. neomjs.com does not serve ${branch}, and no further build is requested.`,
            idle          : `There is no deploy run of ${branch}.`,
            live          : `The newest deploy, of ${commit}, succeeded.`,
            other         : `The newest deploy run, of ${commit}, ended ${newest?.conclusion} without a failed deploy, so no build is requested.`,
            retry         : `${attempts} deploy(s) of ${commit} failed. ${dryRun ? 'A new build would be requested.' : 'A new build is requested.'}`,
            stale         : `The newest deploy run is of ${commit}, and ${branch} is at ${head.slice(0, 10)}, so no build is requested.`,
            wait          : `A deploy of ${commit} is running.`
        },
        needsPerson = action === 'build-failed' || action === 'gave-up';

    if (action === 'retry' && !dryRun) {
        gh(['api', '--method', 'POST', `repos/${repository}/pages/builds`, '--silent']);
    }

    log(needsPerson ? `::error::${messages[action]}` : messages[action]);

    if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${messages[action]}\n`);
    }

    return needsPerson ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exitCode = main();
}
