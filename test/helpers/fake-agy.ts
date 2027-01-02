import fs from 'node:fs';
import readline from 'node:readline';

const scenario = process.argv[2];
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const step = (update: Record<string, unknown>) => emit({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 1, ...update } });
const usage = { input_tokens: 5, output_tokens: 2 };
const result = (extra: Record<string, unknown>) =>
  emit({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1, usage, ...extra } });
const DENIAL_MESSAGE =
  'permission check failed for mcp "claude-alarm/status": user denied permission for mcp(claude-alarm/status)\nDo not attempt to circumvent this denial by rephrasing the command. Proceed without performing this action.';

const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  if (process.env.FAKE_AGY_LOG) {
    fs.appendFileSync(
      process.env.FAKE_AGY_LOG,
      `${JSON.stringify({ argv: process.argv.slice(3), stdinLine: line, env: { CLAUDE_ALARM_AGY_RUN: process.env.CLAUDE_ALARM_AGY_RUN } })}\n`,
    );
  }
  emit({ event: 'init', conversation_id: 'conv-1', init: { model: 'fake', cwd: process.cwd(), tools: [] } });
  if (scenario === 'hang') {
    setTimeout(() => {}, 60_000);
    return;
  }
  if (scenario === 'result-hang' || scenario === 'error-hang') {
    result(scenario === 'error-hang' ? { status: 'ERROR', error: 'quota', response: 'half' } : { response: 'done' });
    // Tells the test that the result has been read.
    step({ state: 'ACTIVE', step_type: 'tool', tool_name: 'after_result' });
    setTimeout(() => {}, 60_000);
    return;
  }
  if (scenario === 'ok') {
    step({ state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: {} } });
    step({ state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: {}, output: 'x' } });
    step({ state: 'DONE', step_type: 'agent_response', text_delta: 'done' });
    result({ response: 'done\n' });
  } else if (scenario === 'tokens') {
    step({ state: 'ACTIVE', step_type: 'agent_response', text_delta: 'd' });
    step({ state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 12873, output_tokens: 1153, cache_read_tokens: 0 } });
    step({ state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 2108, output_tokens: 183, cache_read_tokens: 11941 } });
    result({ response: 'done' });
  } else if (scenario === 'schema') {
    result({ response: '{"answer":"4"}', structured_output: { answer: '4' } });
  } else if (scenario === 'fail') {
    result({ status: 'ERROR', error: 'quota' });
  } else if (scenario === 'noresult') {
    process.stderr.write('boom\n');
    process.exit(3);
  } else if (scenario === 'denied') {
    step({
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'call_mcp_tool',
      tool_info: {
        name: 'call_mcp_tool',
        parameters: { Arguments: {}, ServerName: 'claude-alarm', ToolName: 'status' },
        error: { type: 'TOOL_ERROR', message: DENIAL_MESSAGE },
      },
    });
    step({
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: {}, error: { type: 'TOOL_ERROR', message: 'exit status 1' } },
    });
    process.stderr.write(
      'jetski: no output produced — a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. mcp(<target>)).\n',
    );
    result({ response: '', denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] });
  } else if (scenario === 'denied-stderr-only') {
    process.stderr.write(
      'jetski: no output produced — a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. mcp(<target>)).\n',
    );
    result({ response: '' });
  } else if (scenario === 'stderr-access-denied') {
    process.stderr.write('open C:\\x: Access is denied.\n');
    result({ response: 'done' });
  }
  process.stdin.destroy();
});
