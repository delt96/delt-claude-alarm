// Plays `claude -p --output-format stream-json --verbose`: reads the prompt from stdin and prints one JSON event per line.
const scenario = process.argv[2];
const args = process.argv.slice(3);
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const hang = () => setInterval(() => {}, 1000);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const tools = (flag('--tools') ?? '').split(',').filter(Boolean);
  // Measured on 2.1.352: --json-schema adds this tool to the init list.
  if (flag('--json-schema') !== undefined) tools.push('StructuredOutput');
  let mcpServers = [];
  if (scenario === 'extra-tools') tools.push('PowerShell', 'mcp__obsidian__edit-note');
  if (scenario === 'user-setup') {
    tools.push('PowerShell', 'Skill', 'mcp__notes__read');
    mcpServers = [{ name: 'notes', status: 'connected' }];
  }
  if (scenario === 'structured-tool') tools.push('StructuredOutput');
  if (scenario === 'extra-tools' || scenario === 'mcp-server') mcpServers = [{ name: 'plugin:alarm:claude-alarm', status: 'connected' }];
  const init = { type: 'system', subtype: 'init', session_id: 'sess-1', cwd: process.cwd(), tools, mcp_servers: mcpServers, model: flag('--model') };
  const result = (extra) => emit({ type: 'result', subtype: 'success', is_error: false, result: `echo:${input}`, session_id: 'sess-1', ...extra });

  if (scenario !== 'no-init') emit(init);
  switch (scenario) {
    case 'ok':
      emit({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
      result({ permission_denials: [{ tool_name: 'Write', tool_use_id: 'tu-1', tool_input: { file_path: 'x.txt' } }] });
      break;
    case 'tokens': {
      const answer = (usage, extra = {}, model = 'claude-opus-5-6') =>
        emit({ type: 'assistant', session_id: 'sess-1', parent_tool_use_id: null, message: { model, content: [], usage }, ...extra });
      answer({ input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 20 });
      answer({ input_tokens: 9000, output_tokens: 1 }, { parent_tool_use_id: 'tu-9' });
      answer({ input_tokens: 0, output_tokens: 0 }, {}, '<synthetic>');
      answer({ input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 });
      result({ usage: { output_tokens: 80 } });
      break;
    }
    case 'schema':
      result({ structured_output: { verdict: 'pass', findings: [] } });
      break;
    case 'block':
      result({ result: 'Review below.\n\n```json\n{"verdict":"reject","findings":[]}\n```\n' });
      break;
    case 'is-error':
      emit({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: overloaded', session_id: 'sess-1' });
      break;
    case 'exit-1':
      result({});
      process.exitCode = 1;
      break;
    case 'bad-json':
      process.stdout.write('this is not json\n');
      result({});
      break;
    case 'user-setup':
    case 'no-init':
      result({});
      break;
    case 'no-result':
      break;
    case 'result-hang':
    case 'error-hang':
      result(scenario === 'error-hang' ? { is_error: true, result: 'API Error: overloaded' } : {});
      // Tells the test that the result has been read.
      emit({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'tool_use', name: 'AfterResult', input: {} }] } });
      hang();
      break;
    case 'extra-tools':
    case 'mcp-server':
    case 'structured-tool':
    case 'hang':
      hang();
      break;
  }
});
