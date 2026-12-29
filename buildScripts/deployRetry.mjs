import {spawnSync}      from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {fileURLToPath}  from 'node:url';

/**
 * The workflow whose runs deploy the site, by the `build_type` of the repository's Pages source: the one GitHub generates
 * for a site that is built from a branch, and our own.
 * @type {Object}
 */
const deployWorkflows = {legacy: 'pages-build-deployment', workflow: 'deploy.yml'};

/**
 * How many deploys in a row may fail before the job ends red. A failed one takes about eleven minutes and its end starts
 * the next try, so that is about five hours.
 * @type {Number}
 */
const maxAttempts = 24;

/**
 * How many deploy runs of the source branch are read for the count: the most GitHub lists for one branch.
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
 * @summary Decides what the newest deploy of the Pages source branch needs: nothing, patience, a new commit, or a person.
 *
 * GitHub's Pages service sometimes stays in `syncing_files` until `actions/deploy-pages` cancels the deployment at
 * ten minutes (neomjs/pages#275), and the branch build never tries again. So a failed deploy (`isFailedDeploy`) of the
 * branch head is retried, until `maxAttempts` deploys in a row have failed that way. A retry is a commit of its own
 * (`deployAgain`), so the count spans commits, back to the last deploy that landed. A failed or timed-out `build` is
 * not retried: the same files fail the same way. A run that ended any other way (cancelled, skipped, no jobs) is no
 * evidence of the stall: it is neither retried nor counted. When the runs are cut off before a landed deploy or the cap,
 * the count is only a lower bound, so nothing is retried and a person decides.
 *
 * A newest run of an older commit is stale: the head's own deploy has not started yet, and it decides.
 * @param {Object}   options
 * @param {String}   options.head                      The head commit of the Pages source branch
 * @param {Function} options.jobsOf                    Returns a run's job conclusions by job name
 * @param {Number}   [options.maxAttempts=maxAttempts]
 * @param {Object[]} options.runs                      The deploy runs of the source branch, newest first: `{conclusion, headSha, status}`
 * @param {Boolean}  [options.truncated=false]         Whether older runs exist that `runs` leaves out
 * @returns {{action: String, attempts: Number}} `action`: `idle`, `stale`, `wait`, `live`, `other`, `retry`, `build-failed`, `gave-up` or `unknown`
 */
export function decide({head, jobsOf, maxAttempts: cap = maxAttempts, runs, truncated = false}) {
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

    let attempts = 1,
        complete = !truncated;

    for (const run of runs.slice(1)) {
        if (attempts === cap) {
            break;
        }

        if (run.conclusion === 'success') {
            complete = true;
            break;
        }

        // a failed deploy fails its run, so no other run needs a look at its jobs
        if (run.conclusion === 'failure' && isFailedDeploy(jobsOf(run))) {
            attempts++;
        }
    }

    return {action: attempts >= cap ? 'gave-up' : complete ? 'retry' : 'unknown', attempts};
}

/**
 * @summary Runs a command and returns what it printed.
 * @param {String}   command
 * @param {String[]} args
 * @returns {String}
 */
function run(command, args) {
    const {status, stderr, stdout} = spawnSync(command, args, {encoding: 'utf8'});

    if (status !== 0) {
        throw new Error(`${command} ${args.join(' ')} failed: ${stderr.trim()}`);
    }

    return stdout;
}

/**
 * @summary Pushes an empty commit onto the Pages source branch and has it deployed. That deploy can land.
 *
 * GitHub takes the commit as the deployment's ID, and the deploy that timed out has cancelled that one. No later deploy
 * of such a commit has ever landed here (neomjs/pages#284), so neither a re-run nor a requested build of the head helps.
 * @param {Object}   options
 * @param {String}   options.branch
 * @param {Function} options.git      Takes the `git` arguments and throws when `git` fails
 * @param {String}   options.head     The commit whose deploy failed
 * @param {Function} options.readHead Reads the branch's head commit
 * @param {Function} options.start    Starts the deploy when the push itself doesn't
 * @returns {Boolean} `false` when the branch moved first: nothing was pushed, and the newer commit has its own deploy
 */
function deployAgain({branch, git, head, readHead, start}) {
    if (git(['rev-parse', 'HEAD']).trim() !== head) {
        return false;
    }

    git([
        '-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
        'commit', '--quiet', '--allow-empty', '--message', `chore(deploy): deploy again after the stalled deploy of ${head.slice(0, 10)} (#284)`
    ]);

    try {
        git(['push', '--quiet', 'origin', `HEAD:${branch}`]);
    } catch (error) {
        if (readHead() === head) {
            throw error;
        }

        return false;
    }

    start();

    return true;
}

/**
 * @summary Reads the Pages source head and the branch's deploy runs, and deploys again when `decide` says `retry`.
 *
 * `--dry-run` reports the decision and pushes nothing. Without it, the checkout must be at the branch's head.
 * A push made with the token of a workflow starts no other workflow, so our own is started after it.
 * @param {Object}   [options]
 * @param {String[]} [options.argv=process.argv]
 * @param {Object}   [options.env=process.env]
 * @param {Function} [options.gh]                 Takes the `gh` arguments and returns what `gh` printed
 * @param {Function} [options.git]                Takes the `git` arguments and returns what `git` printed
 * @param {Function} [options.log=console.log]
 * @returns {Number} The exit code: 1 when a person is needed
 */
export function main({argv = process.argv, env = process.env, gh = args => run('gh', args), git = args => run('git', args), log = console.log} = {}) {
    const
        dryRun     = argv.includes('--dry-run'),
        repository = env.GITHUB_REPOSITORY || 'neomjs/pages',
        pages      = JSON.parse(gh(['api', `repos/${repository}/pages`, '--jq', '{branch: .source.branch, type: .build_type}'])),
        {branch}   = pages,
        workflow   = deployWorkflows[pages.type],
        readHead   = () => gh(['api', `repos/${repository}/commits/${branch}`, '--jq', '.sha']).trim(),
        head       = readHead(),
        runs       = JSON.parse(gh([
            'run', 'list', '--repo', repository, '--workflow', workflow, '--branch', branch, '--limit', String(historyLimit),
            '--json', 'conclusion,databaseId,headSha,status'
        ])),
        jobsOf     = ({databaseId}) => Object.fromEntries(JSON.parse(gh([
            'run', 'view', String(databaseId), '--repo', repository,
            '--json', 'jobs', '--jq', '[.jobs[] | [.name, .conclusion]]'
        ]))),
        start      = () => workflow === deployWorkflows.workflow && gh(['workflow', 'run', workflow, '--repo', repository, '--ref', branch]),
        decision   = decide({head, jobsOf, runs, truncated: runs.length >= historyLimit}),
        {attempts} = decision,
        moved      = decision.action === 'retry' && !dryRun && !deployAgain({branch, git, head, readHead, start}),
        action     = moved ? 'moved' : decision.action,
        [newest]   = runs,
        commit     = newest?.headSha.slice(0, 10),
        messages   = {
            'build-failed': `The build of ${commit} failed, and a new build of the same files fails the same way. It needs a change.`,
            'gave-up'     : `${attempts} deploys in a row failed, the last one of ${commit}. neomjs.com does not serve ${branch}, and no further commit is pushed.`,
            idle          : `There is no deploy run of ${branch}.`,
            live          : `The newest deploy, of ${commit}, succeeded.`,
            moved         : `${branch} moved past ${commit}, whose deploy failed. Nothing is pushed, because the newer commit has its own deploy.`,
            other         : `The newest deploy run, of ${commit}, ended ${newest?.conclusion} without a failed deploy, so nothing is pushed.`,
            retry         : `${attempts} deploy(s) in a row failed, the last one of ${commit}. ${dryRun ? 'An empty commit would be pushed' : 'An empty commit is pushed'} to deploy again.`,
            stale         : `The newest deploy run is of ${commit}, and ${branch} is at ${head.slice(0, 10)}, so nothing is pushed.`,
            unknown       : `At least ${attempts} deploys in a row failed, the last one of ${commit}. The newest ${runs.length} runs do not show where the row began, so the cap of ${maxAttempts} may be spent and nothing is pushed.`,
            wait          : `A deploy of ${commit} is running.`
        },
        needsPerson = ['build-failed', 'gave-up', 'unknown'].includes(action);

    log(needsPerson ? `::error::${messages[action]}` : messages[action]);

    if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${messages[action]}\n`);
    }

    return needsPerson ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exitCode = main();
}
