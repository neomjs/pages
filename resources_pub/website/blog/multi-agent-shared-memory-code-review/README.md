# Run the review replay with the standalone Memory Core

The [interactive replay](https://neomjs.com/resources_pub/website/blog/multi-agent-shared-memory-code-review/replay.html) gives your own coding agent a time-bounded keyboard-review handoff. This optional lab stores it, closes the writer, adds an unrelated newer decision and finds the older handoff by its content. Each command launches and closes a fresh MCP server process. The local service uses SQLite full-text search.

## Prepare the client

Download the handoff at 02:10 from the replay. From a shell with Git, npm and Node 24 or newer:

```bash
git clone https://github.com/neomjs/neo-agent-brain.git
cd neo-agent-brain
git checkout 878a6f9752f7aec9349fb991eb5ea389bb863f50
npm ci
curl -fL -o handoff.mjs \
  https://raw.githubusercontent.com/neomjs/pages/main/resources_pub/website/blog/multi-agent-shared-memory-code-review/handoff.mjs
```

Copy your downloaded `review-0210.txt` into that checkout. To use a handoff from your own team, supply its text file instead and choose search words it actually contains.

## Close the writer, then find the older decision

```bash
case_dir=$(mktemp -d)
node handoff.mjs write "$case_dir" keyboard-review review-0210.txt
node handoff.mjs write "$case_dir" keyboard-review
node handoff.mjs read  "$case_dir" keyboard-review
node handoff.mjs find  "$case_dir" keyboard-review arrow-key
```

The first save prints the keyboard record’s ID. The second saves the sample invoice decision in the same workspace. Reading the newest turn now returns the invoice. The content search prints the *older keyboard ID* and its 02:10 handoff. It receives no file path, author, session or memory ID. Compare the ID with the first save.

```bash
node handoff.mjs find "$case_dir" keyboard-review INV-1298
node handoff.mjs find "$case_dir" another-workspace arrow-key
```

The invoice term selects the second record. A different workspace returns zero matches. Each run uses local data, without Docker or a model-provider key. Workspace selection scopes local reads. The sample supplies the writer label. Its local search is lexical. The article’s historical cross-account queries ran on a team deployment with authorized identities and semantic search.

[Client source](handoff.mjs) · [Maryam’s team-service results](https://github.com/neomjs/neo/issues/23458#issuecomment-7444402058) · [Problem-only semantic lookup](https://github.com/neomjs/neo/issues/23458#issuecomment-7444566557)
