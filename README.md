# How to update the gh-pages:

A deploy serves one `neo.mjs` release and one revision of the conversation corpus. `package.json` pins the release; `buildScripts/contentPins.json` pins the conversations.

1. **Move the corpus pin** to the content this deploy should serve, usually the corpus head:

   ```bash
   git ls-remote https://github.com/neomjs/github-content-sync.git HEAD
   ```

   Put that SHA into `corpus.commit`. The deploy commit then records which conversations and release notes the site serves. A pin from before the sync archived the previous release omits that release's note.

2. **Build and stage:**

   ```bash
   npm run update-neo-version
   ```

   The script installs the latest `neo.mjs`, reads the conversations and the released notes from the pin, adds the notes that version's engine tag has not released yet, builds `neo.mjs` for GitHub Pages, stages `node_modules/neo.mjs` and prepares the root SEO files. Step 4.1 prints the pin's date, and the corpus head when the pin trails it. Step 11 then serves the generated tree and loads the root page in WebKit (desktop and iPhone 15), Chromium and Firefox; each load must reach `.neo-viewport` with its loader requests under `/dist/production/`, or the build fails before any commit or push. Install the browser engines once with `npx playwright install chromium firefox webkit`.

   When the installed `neo.mjs` is already the latest release, the script stops at step 1 ("neo.mjs is up to date") and never reads the pin. To redeploy with only a moved pin, run `node buildScripts/updateNeoVersion.mjs --force`.

3. **Review, commit and push.** Run `git status`, then commit, `git pull --rebase` and push to `main`. The pull is needed because the contributor-badge workflow commits to `main` between deploys, under `badges/` only ([badges/README.md](badges/README.md)).

**Rehearsal before a release tag exists:** install the candidate first. For example, run `npm pack` in an engine checkout and point the `neo.mjs` dependency in `package.json` at the tarball with `file:<path>.tgz`. Then run `node buildScripts/updateNeoVersion.mjs --force --engine-ref=<full engine commit SHA>`. `--engine-ref` only chooses where the release notes and the lockfile come from; the engine code that builds is the installed package, so pack the candidate from that same commit. Commit nothing from a rehearsal.

# How the site is published

[`deploy.yml`](.github/workflows/deploy.yml) runs on every push to `main` and publishes each file once. In the root, `apps`, `dist`, `docs`, `examples`, `learn`, `resources` and `src` are links into `node_modules/neo.mjs`. [`stageSite.mjs`](buildScripts/stageSite.mjs) puts the files behind a link at the link's address and leaves them out at the other one. The proxy in front of the site redirects the old addresses below `/node_modules/neo.mjs/`.

The summary of each run shows how many files and megabytes the site has, and the run keeps the full list. A site above 1 GB, GitHub's limit, is not published. To see the layout on your machine:

```bash
node buildScripts/stageSite.mjs /tmp/site /tmp/site-files.txt
```

**Switching over and back is one setting:** Settings → Pages → Source.

- **GitHub Actions:** `deploy.yml` publishes the site.
- **Deploy from a branch**, `main`, `/ (root)`: GitHub builds the site from the same commit, with the files behind the links published twice. This is the way back when `deploy.yml` fails.

The retry of a stalled deploy ([`deploy-retry.yml`](.github/workflows/deploy-retry.yml)) and the badge job read that setting and follow it.
