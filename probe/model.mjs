import { createServer } from 'node:http';

export async function syntheticModel() {
  const seen = [];
  const server = createServer(async (request, response) => {
    if (request.url.endsWith('/models')) {
      response.setHeader('content-type', 'application/json');
      return response.end(
        JSON.stringify({ object: 'list', data: [{ id: 'synthetic-model', object: 'model' }] }),
      );
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      response.statusCode = 404;
      return response.end('{}');
    }
    const tools = (input.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
    const messages = input.messages ?? [];
    const after = messages.slice(messages.findLastIndex(({ role }) => role === 'user'));
    const results = after
      .filter(({ role }) => role === 'tool')
      .map(({ content }) =>
        typeof content === 'string' ? content : content.map(({ text }) => text).join(''),
      );
    const asked = JSON.stringify(messages.filter(({ role }) => role === 'user').at(-1) ?? '');
    const wanted = /probe (\d+)/.exec(asked)?.[1];
    seen.push({ at: Date.now(), tools, wanted, results });
    const call = wanted && tools.includes('codemode') && !results.length;
    const code = `const probe = async (name, args) => { try { text(name + ': ' + JSON.stringify(await tools[name](args)).slice(0, 600)); } catch (error) { text(name + ' failed: ' + String(error?.message ?? error).slice(0, 600)); } };
await probe('bash', { command: 'cat /workspace/probe-marker; echo command-${wanted}' });
await probe('browser', { action: 'open', url: 'https://example.com' });
text('tools: ' + Object.keys(tools).join(' ').slice(0, 800));`;
    const message = call
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: `call_${Date.now()}`,
              type: 'function',
              function: { name: 'codemode', arguments: JSON.stringify({ code }) },
            },
          ],
        }
      : { role: 'assistant', content: 'Synthetic answer.' };
    const base = {
      id: `synthetic-${Date.now()}`,
      created: Math.floor(Date.now() / 1000),
      model: 'synthetic-model',
    };
    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    const finish = call ? 'tool_calls' : 'stop';
    if (!input.stream) {
      response.setHeader('content-type', 'application/json');
      return response.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: finish }],
          usage,
        }),
      );
    }
    response.setHeader('content-type', 'text/event-stream');
    const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
    const chunk = { ...base, object: 'chat.completion.chunk' };
    send({ ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] });
    send({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    send({ ...chunk, choices: [], usage });
    response.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    seen,
    close: () => server.close(),
  };
}
