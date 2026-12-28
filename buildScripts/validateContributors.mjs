import fs                           from 'node:fs';
import path                         from 'node:path';
import process                      from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const
    ISO_TIMESTAMP_RE  = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/,
    MAX_REASON_LENGTH = 240,
    POLICY_INT_KEYS   = Object.freeze([
        'maxTicketsPerDay',
        'maxOpenTickets',
        'maxReleasedPushesPerDay',
        'heldPrAutoCloseDays',
        'maxRefusalsPerDay',
        'goodFirstIssueMaxMerges'
    ]),
    POLICY_ARRAY_KEYS = Object.freeze([
        'offeredLabels',
        'protectedFiles'
    ]);

/**
 * @summary Checks whether a value is a non-null plain object (not an array).
 * @param {*} value
 * @returns {Boolean}
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Parses a strict ISO-8601 timestamp with timezone into epoch milliseconds, rejecting nonexistent
 * calendar dates (such as February 29 in a non-leap year) and returning `null` when invalid.
 * @param {*} value
 * @returns {Number|null}
 */
export function parseStrictIsoMs(value) {
    if (typeof value !== 'string') return null;

    const match = ISO_TIMESTAMP_RE.exec(value);

    if (!match) return null;

    const
        year   = Number(match[1]),
        month  = Number(match[2]),
        day    = Number(match[3]),
        hour   = Number(match[4]),
        minute = Number(match[5]),
        second = Number(match[6]),
        ms     = match[7] ? Number(match[7].padEnd(3, '0')) : 0,
        tz     = match[8];

    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return null
    }

    const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));

    if (utcCheck.getUTCFullYear() !== year ||
        utcCheck.getUTCMonth() !== month - 1 ||
        utcCheck.getUTCDate() !== day ||
        utcCheck.getUTCHours() !== hour ||
        utcCheck.getUTCMinutes() !== minute ||
        utcCheck.getUTCSeconds() !== second ||
        utcCheck.getUTCMilliseconds() !== ms) {
        return null
    }

    let offsetMs = 0;

    if (tz !== 'Z') {
        const
            sign   = match[9] === '+' ? 1 : -1,
            tzHour = Number(match[10]),
            tzMin  = Number(match[11]);

        if (tzHour > 23 || tzMin > 59) return null;

        offsetMs = sign * (tzHour * 60 + tzMin) * 60 * 1000
    }

    return utcCheck.getTime() - offsetMs
}

/**
 * @summary Returns the UTC timestamp for the exact one-year anniversary of `sinceMs`, clamping February 29
 * to February 28 when the following year is not a leap year.
 * @param {Number} sinceMs
 * @returns {Number}
 */
export function oneYearAnniversaryMs(sinceMs) {
    const
        start      = new Date(sinceMs),
        nextYear   = start.getUTCFullYear() + 1,
        month      = start.getUTCMonth(),
        maxDay     = new Date(Date.UTC(nextYear, month + 1, 0)).getUTCDate(),
        clampedDay = Math.min(start.getUTCDate(), maxDay);

    return Date.UTC(
        nextYear,
        month,
        clampedDay,
        start.getUTCHours(),
        start.getUTCMinutes(),
        start.getUTCSeconds(),
        start.getUTCMilliseconds()
    )
}

/**
 * @summary Checks whether a value is a non-empty GitHub handle string with no whitespace.
 * @param {*} value
 * @returns {Boolean}
 */
function isHandle(value) {
    return typeof value === 'string' && value.length > 0 && !/\s/.test(value)
}

/**
 * @summary Checks whether a value is a positive safe integer (GitHub numeric account id).
 * @param {*} value
 * @returns {Boolean}
 */
function isAccountId(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * @summary Checks whether a value is a valid HTTPS URL string.
 * @param {*} value
 * @returns {Boolean}
 */
function isHttpsUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return false;

    try {
        const parsed = new URL(value);

        return parsed.protocol === 'https:' && parsed.hostname.length > 0
    } catch {
        return false
    }
}

/**
 * @summary Validates the contents of `contributors/policy.json`, ensuring all required keys exist,
 * every limit is a positive integer, `since` is a strict ISO-8601 timestamp, and label/file
 * inventories are non-empty arrays of unique strings.
 * @param {*} policy
 * @returns {String[]} List of validation error messages (empty when valid).
 */
export function validatePolicy(policy) {
    const errors = [];

    if (!isPlainObject(policy)) {
        return ['policy.json must be a JSON object']
    }

    if (policy.schemaVersion !== 1) {
        errors.push('policy.json: schemaVersion must be integer 1')
    }

    if (!Object.hasOwn(policy, 'since')) {
        errors.push('policy.json: missing required key "since"')
    } else if (parseStrictIsoMs(policy.since) === null) {
        errors.push('policy.json: since must be a valid ISO-8601 timestamp with timezone')
    }

    for (const key of POLICY_INT_KEYS) {
        if (!Object.hasOwn(policy, key)) {
            errors.push(`policy.json: missing required key "${key}"`);
            continue
        }

        const value = policy[key];

        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            errors.push(`policy.json: "${key}" must be a positive integer`)
        }
    }

    for (const key of POLICY_ARRAY_KEYS) {
        if (!Object.hasOwn(policy, key)) {
            errors.push(`policy.json: missing required key "${key}"`);
            continue
        }

        const list = policy[key];

        if (!Array.isArray(list) || list.length === 0) {
            errors.push(`policy.json: "${key}" must be a non-empty array of strings`);
            continue
        }

        const seen = new Set();

        for (let i = 0; i < list.length; i++) {
            const item = list[i];

            if (typeof item !== 'string' || item.trim().length === 0 || item !== item.trim()) {
                errors.push(`policy.json: "${key}[${i}]" must be a non-empty trimmed string`);
                continue
            }

            if (seen.has(item)) {
                errors.push(`policy.json: "${key}" contains duplicate entry "${item}"`)
            }

            seen.add(item)
        }
    }

    return errors
}

/**
 * @summary Validates `contributors/regulars.json`: unique numeric account ids, handles, HTTPS evidence
 * links, two distinct maintainers (`proposedBy` and `approvedBy`), and a validity span of at most one year.
 * @param {*} regulars
 * @returns {{errors: String[], ids: Set<Number>}}
 */
export function validateRegulars(regulars) {
    const
        errors = [],
        ids    = new Set();

    if (!Array.isArray(regulars)) {
        return {errors: ['regulars.json must be a JSON array'], ids}
    }

    for (let i = 0; i < regulars.length; i++) {
        const
            entry  = regulars[i],
            prefix = `regulars.json[${i}]`;

        if (!isPlainObject(entry)) {
            errors.push(`${prefix}: entry must be a JSON object`);
            continue
        }

        if (!isAccountId(entry.id)) {
            errors.push(`${prefix}: id must be a positive integer`)
        } else if (ids.has(entry.id)) {
            errors.push(`${prefix}: duplicate account id ${entry.id}`)
        } else {
            ids.add(entry.id)
        }

        if (!isHandle(entry.login)) {
            errors.push(`${prefix}: login must be a non-empty GitHub handle`)
        }

        if (!isHttpsUrl(entry.evidenceUrl)) {
            errors.push(`${prefix}: evidenceUrl must be a valid https:// URL`)
        }

        if (!isHandle(entry.proposedBy)) {
            errors.push(`${prefix}: proposedBy must be a non-empty maintainer handle`)
        }

        if (!isHandle(entry.approvedBy)) {
            errors.push(`${prefix}: approvedBy must be a non-empty maintainer handle`)
        }

        if (isHandle(entry.proposedBy) && isHandle(entry.approvedBy) &&
            entry.proposedBy.toLowerCase() === entry.approvedBy.toLowerCase()) {
            errors.push(`${prefix}: proposedBy and approvedBy must be two distinct maintainers`)
        }

        const
            sinceMs = parseStrictIsoMs(entry.since),
            untilMs = parseStrictIsoMs(entry.until);

        if (sinceMs === null) {
            errors.push(`${prefix}: since must be a valid ISO-8601 timestamp with timezone`)
        }

        if (untilMs === null) {
            errors.push(`${prefix}: until must be a valid ISO-8601 timestamp with timezone`)
        }

        if (sinceMs !== null && untilMs !== null) {
            if (untilMs <= sinceMs) {
                errors.push(`${prefix}: until must be later than since`)
            } else if (untilMs > oneYearAnniversaryMs(sinceMs)) {
                errors.push(`${prefix}: validity window between since and until must not exceed one year`)
            }
        }
    }

    return {errors, ids}
}

/**
 * @summary Validates `contributors/paused.json`: unique numeric account ids, handles, start timestamp,
 * neutral non-empty reason, and exactly two distinct maintainers in `decidedBy`.
 * @param {*} paused
 * @returns {{errors: String[], ids: Set<Number>}}
 */
export function validatePaused(paused) {
    const
        errors = [],
        ids    = new Set();

    if (!Array.isArray(paused)) {
        return {errors: ['paused.json must be a JSON array'], ids}
    }

    for (let i = 0; i < paused.length; i++) {
        const
            entry  = paused[i],
            prefix = `paused.json[${i}]`;

        if (!isPlainObject(entry)) {
            errors.push(`${prefix}: entry must be a JSON object`);
            continue
        }

        if (!isAccountId(entry.id)) {
            errors.push(`${prefix}: id must be a positive integer`)
        } else if (ids.has(entry.id)) {
            errors.push(`${prefix}: duplicate account id ${entry.id}`)
        } else {
            ids.add(entry.id)
        }

        if (!isHandle(entry.login)) {
            errors.push(`${prefix}: login must be a non-empty GitHub handle`)
        }

        if (parseStrictIsoMs(entry.since) === null) {
            errors.push(`${prefix}: since must be a valid ISO-8601 timestamp with timezone`)
        }

        if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0 || entry.reason.length > MAX_REASON_LENGTH) {
            errors.push(`${prefix}: reason must be a non-empty string up to ${MAX_REASON_LENGTH} characters`)
        }

        if (!Array.isArray(entry.decidedBy) || entry.decidedBy.length !== 2) {
            errors.push(`${prefix}: decidedBy must list exactly two distinct maintainers`)
        } else {
            const [first, second] = entry.decidedBy;

            if (!isHandle(first) || !isHandle(second)) {
                errors.push(`${prefix}: decidedBy entries must be non-empty maintainer handles`)
            } else if (first.toLowerCase() === second.toLowerCase()) {
                errors.push(`${prefix}: decidedBy must name two distinct maintainers`)
            }
        }
    }

    return {errors, ids}
}

/**
 * @summary Validates all three contributor policy artifacts together, including cross-list exclusivity
 * so no numeric account id can appear in both `regulars.json` and `paused.json`.
 * @param {Object} data
 * @param {*}      data.policy
 * @param {*}      data.regulars
 * @param {*}      data.paused
 * @returns {{errors: String[], ok: Boolean}}
 */
export function validateContributorsData({paused, policy, regulars}) {
    const
        policyErrors   = validatePolicy(policy),
        regularsResult = validateRegulars(regulars),
        pausedResult   = validatePaused(paused),
        errors         = [...policyErrors, ...regularsResult.errors, ...pausedResult.errors];

    for (const id of regularsResult.ids) {
        if (pausedResult.ids.has(id)) {
            errors.push(`account id ${id} appears in both regulars.json and paused.json`)
        }
    }

    return {errors, ok: errors.length === 0}
}

/**
 * @summary Reads and validates `policy.json`, `regulars.json`, and `paused.json` from `dir`.
 * @param {String} dir
 * @returns {{errors: String[], ok: Boolean}}
 */
export function validateContributorsDir(dir) {
    const
        files  = ['policy.json', 'regulars.json', 'paused.json'],
        parsed = {},
        errors = [];

    for (const file of files) {
        const filePath = path.join(dir, file);

        if (!fs.existsSync(filePath)) {
            errors.push(`missing required file ${file}`);
            continue
        }

        try {
            parsed[file] = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        } catch (error) {
            errors.push(`invalid JSON in ${file}: ${error.message}`)
        }
    }

    if (errors.length > 0) {
        return {errors, ok: false}
    }

    return validateContributorsData({
        paused  : parsed['paused.json'],
        policy  : parsed['policy.json'],
        regulars: parsed['regulars.json']
    })
}

/**
 * @summary CLI entrypoint validating `contributors/` (or `--dir <path>`) and returning exit code `0` or `1`.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @returns {Number}
 */
export function main(argv = process.argv.slice(2)) {
    const
        dirIdx    = argv.indexOf('--dir'),
        targetDir = dirIdx !== -1 && argv[dirIdx + 1]
            ? path.resolve(argv[dirIdx + 1])
            : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'contributors'),
        result    = validateContributorsDir(targetDir);

    if (!result.ok) {
        for (const err of result.errors) {
            process.stderr.write(`contributors-check: ${err}\n`)
        }

        return 1
    }

    process.stdout.write(`contributors-check: OK (${targetDir})\n`);
    return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    process.exit(main())
}
