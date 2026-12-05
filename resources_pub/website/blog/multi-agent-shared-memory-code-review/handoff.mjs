import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {resolve} from 'node:path';

const [mode, dataRoot, workspace = 'review-desk'] = process.argv.slice(2);
if (!['write', 'read'].includes(mode) || !dataRoot) {
    throw Error('Usage: node handoff.mjs write|read DATA_DIR [WORKSPACE]');
}

const client = new Client({name: 'decision-lab-' + mode, version: '1.0'});
const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('ai/mcp/server/memory-core/standalone.mjs'),
           '--data-root', resolve(dataRoot), '--workspace', workspace,
           '--session-id', 'desk-' + mode]
});
await client.connect(transport);
try {
    const writing = mode === 'write';
    const result = await client.callTool(writing ? {
        name: 'add_memory',
        arguments: {
            agent: 'desk-writer',
            prompt: 'Hand over the evidence rule for a change to keyboard navigation.',
            decisionContext: 'Local exercise. Keep the public decision and its source together.',
            response: 'Existing non-CI coverage follows the changed feature. Grace credits Tobi with choosing that trigger. Even a silent PR description still owes the browser journey. Source: https://github.com/neomjs/neo/pull/15123#pullrequestreview-4681493188'
        }
    } : {
        name: 'query_recent_turns',
        arguments: {limit: 1, detail: 'full', projection: 'public'}
    });
    if (result.isError) throw Error(JSON.stringify(result.content));
    const data = result.structuredContent;
    if (writing) console.log('saved', data.id, data.sessionId);
    else if (!data.turns.length) console.log('0 turns');
    else {
        const turn = data.turns[0];
        console.log('recalled', turn.id, turn.sessionId, turn.agent);
        console.log(turn.response);
    }
} finally {
    await client.close();
}
