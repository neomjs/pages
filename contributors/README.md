# Contributor policy and lists

These three files hold the single public copy of Neo's contributor limits (`policy.json`), regular contributors (`regulars.json`), and paused accounts (`paused.json`), keyed by GitHub's numeric account id.

To add a regular contributor (lifting only the daily and open-ticket limits of three), one maintainer opens a pull request citing a public link to a contribution that helped somebody else in the project, and a second maintainer approves it for up to one year.

Regular status ends automatically on its `until` date, or earlier through a pull request removing the entry.

To pause an account that continues past refusals, two maintainers record its numeric id, handle, start date, and a neutral reason in `paused.json`, which stops automated test runs and maintainer wakes until lifted.

A maintainer lifts a pause by opening a pull request removing the entry from `paused.json`, and every change under `contributors/` is checked automatically before merge.
