import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const [mode, dataRoot, workspace = 'invoice-review', handoffPath] = process.argv.slice(2);
if (!['write', 'read'].includes(mode) || !dataRoot) {
    throw Error('Usage: node handoff.mjs write|read DATA_DIR [WORKSPACE] [HANDOFF.txt]');
}

// The browser exports just the records available at the time the reader selected.
const handoffText = mode === 'write' && handoffPath ? await readFile(handoffPath, 'utf8') : null;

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
            prompt: handoffText !== null ? 'Pass this review record to the next reader.' : 'Choose the invoice set for an attachment in this exercise.',
            decisionContext: 'Local reader exercise. Only the shareable record belongs in the response.',
            response: handoffText ?? 'D1: the exercise owner chose the inspected preview. Attach through INV-1258. The full export still ends at INV-1298.'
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
