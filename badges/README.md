# Contributor badges

One folder per outside contributor, served under `https://neomjs.com/badges/`. It shows where an account stands on the Neo.mjs contributor ladder ([neomjs/neo#20892](https://github.com/neomjs/neo/issues/20892)), and it is the one place on neomjs.com that says whose badge it is.

| File | What it is |
|---|---|
| `<login>-<id>/index.html` | the account's record: handle, rung, merged pull requests, the first merge, the lines to paste |
| `<login>-<id>/<repository>-<number>/index.html` | the page for one outside merge since `MERGE_PAGES_SINCE`: the reviewer's plain-words sentence (or a neutral title), the pull request, and the account's record |
| `<login>-<id>/card.svg` | the card, 244 × 60 px, wider only for a very long handle |
| `<login>-<id>/plate.svg` | the plate, 28 px high, for a row of README badges |
| `<login>-<id>/medal.svg` | the medal |
| `share-<slug>.png` | the link-preview image for each rung, 1200 × 627 px, shown when a record or merge page's address is pasted into LinkedIn or X (names no handle and no rung number) |

`<id>` is GitHub's numeric account id and decides whose folder it is. `<login>` is the lowercase login, the readable part. A static file per rung would let any account show any rung, and a folder named by the login alone would hand a badge to whoever claims a freed login.

## The rules

- **A published folder is never repurposed.** It goes only when its holder asks.
- **The folders are generated.** Every run rewrites all of them from `ledger.json` and GitHub's public merge record, so a hand edit inside a folder does not last. The run seals the ledger it writes (`digest`); after a hand edit the seal no longer matches, and the next run uses nothing of that ledger: which accounts hold a badge, their counts and their logins all come from GitHub again. Two things GitHub cannot give back go with it: an account's earlier logins, and the standing of an account that has since joined the team. To keep them, restore the last sealed `ledger.json` from the repository's history instead of editing it.
- **What is counted:** the pull requests an account merged from outside, in the public repositories of the organisation. One it merged as a member or collaborator of that repository does not count.
- **A count does not go down by itself.** Search sometimes answers low for a while, so a run keeps the higher count and warns.
- **An account a run cannot read** keeps the folder it has, and gets none if it has none. That is an account that no longer answers, one search may not list, or one whose login the engine gives no folder name. The run warns and goes on.
- **Who gets a folder:** an account outside the team, not a bot, with a merged pull request in a public repository of the organisation since `BADGES_SINCE` in neomjs/neo's `buildScripts/util/contributorStanding.mjs`. That time lies before the organisation's first pull request, so every such merge counts; while it is unset, a run writes nothing and removes nothing. A pull request whose author deleted the account earns nothing: GitHub hands it to a placeholder account, and search lists no pull request for that one.
- **Who gets a merge page:** every outside merge with `hasMergePage(mergedAt)` against `MERGE_PAGES_SINCE` in neomjs/neo's `buildScripts/util/contributorStanding.mjs`. Switching `MERGE_PAGES_SINCE` off (`null`) or moving it forward stops both thread reads and page emission for ineligible retained rows while keeping the account's record. No page is written for earlier merges, and no backfill runs. A merge in a repository `mergePageFolder()` refuses (such as `.github`) gets no page; the run warns and goes on. The rung and day are sealed in `ledger.json` at the first complete run that sees the merge (reconciling known ledger rows if search omits one, or deferring attribution if unrecorded history is missing) so a later merge changes no earlier page. The headline is the latest `In plain words:` line from an independent account with write access to that pull request's repository (always excluding the pull request author by stable account id even if they later gain write access). A review says itself whether its author can push (GraphQL `authorCanPushToRepository`). A comment counts when its author has such a review on the same pull request; otherwise the repository's permission read decides, and a 403 there refuses the line (never substituted with `neomjs/pages` permissions). Apart from the one run `sentenceRepair` records, a thread is read only while the 24-hour window after the merge is still open; at or after expiry no thread read occurs and the last observed sentence (or a neutral title) is sealed with the row. Sentences never fall back to the pull request's title or body, are escaped, single-line, capped at 160 characters, and refused if they hold an address (explicit scheme, plain domain or email) while allowing ordinary product names such as `Neo.mjs`. A renamed account's merge pages are written under each of its folders with the canonical address pointing at the current one.
- **Who the team is:** an account that may write to this repository. GitHub answers a pull request's association for whoever asks, and the organisation's memberships are not public, so a run's token reads a member's pull request as a contributor's. What that token can ask is this repository's permission for an account, and `admin` or `write` is the team. A member without write access here would read as outside; every member has it. A run that gets no answer to that question writes nothing.
- **A rename** adds a folder for the new login. The old one stays, so a pasted line keeps working, and both show the current handle.
- **An account that joins the team** keeps its folder at its last outside standing.
- **To be left out,** the holder opens an issue in this repository from that account, and a maintainer adds the account's numeric id to `optout.json`. The next run removes the folders and the ledger entry and writes neither again.
- **A badge is shown as an image,** so it uses system fonts, no script and nothing outside its file, and the handle and the rung are printed on it. The generator refuses to write a badge that breaks this.

## The parts

| Part | Job |
|---|---|
| `generate.mjs` | the run: who merged since the last run, the whole record of each account that is due, open merge-page sentence reads, every folder and merge page again |
| `art.mjs` | the three forms, the record page, the merge page and the share image SVG |
| `share-<slug>.png` | the seven static link-preview PNGs, one per rung; made once and again only when the art changes, never by a scheduled run |
| `ledger.json` | per account the id, the logins it has had, the count, the first merge and any sealed/open post-cutover merge rows (`repo`, `number`, `mergedAt`, `rung`, `sentence`, `sealed`); `cursor` is the newest outside merge a run has seen; `sentenceRepair` is the time of the one run that also reads sealed and expired rows without a sentence, and while it is missing the next run with merge pages on is that run |
| `optout.json` | the account ids that asked to be left out, as a JSON array of numbers; the run refuses any other shape and writes nothing, because a quoted id skips nobody. The merge comment in neomjs/neo reads this file at this path on `main` and offers no badge to a listed account, so the path and the shape change only together with that reader |
| `fixture.json` | an invented record for a run without the network |
| `fixture-edited-ledger.json` | the same with a ledger whose seal does not match: a forged count, a forged login, a team account and an account from before the launch, none of which the run keeps |
| `.github/workflows/contributor-badges.yml` | runs the generator twice an hour, commits under `badges/` only, and makes sure the site is built |

The rungs, the test for "outside", the folder name and the pasted line are not defined here. The workflow checks them out of neomjs/neo.

## A run without the network

```bash
node badges/generate.mjs --neo ../neo --dry --fixture badges/fixture.json --sheet
```

It prints the folder it wrote. `sheet.html` there shows every badge as an image on GitHub's light and dark backgrounds. `--dry --since <ISO time>` instead of the fixture reads GitHub (reviews need `GITHUB_TOKEN`) and shows what a run would write if the launch time were that one.

## Rebuilding the share images

```bash
node badges/generate.mjs --neo ../neo --share-images
```

Draws `badges/share-<slug>.png` (1200 × 627 px) for every rung from `renderShareImage()` in `art.mjs`, using Playwright from the `--neo` checkout. Run it only when the art or the ladder changes and commit the resulting PNGs; the scheduled workflow never draws them.

## When a run fails

- **"The rung … has no art":** the ladder in neomjs/neo gained a rung. Add its colours to `PALETTE` in `art.mjs`.
- **"The rung … has no share image":** `badges/share-<slug>.png` is missing for a rung in `RUNGS`. Run `node badges/generate.mjs --neo ../neo --share-images` and commit the file.
- **"GitHub refused the build request":** the commit is on `main` and the site was not rebuilt. Any push to `main` by a person publishes it.
