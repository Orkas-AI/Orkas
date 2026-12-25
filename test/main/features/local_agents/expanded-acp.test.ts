import { expect, it, vi } from 'vitest';
import { makeAcpBackend } from '../../../../src/main/features/local_agents/backends/_acp';
import {
  antigravityBackend, copilotBackend, cursorBackend, dshBackend, geminiBackend, kimiBackend, mcodeBackend, traecliBackend,
} from '../../../../src/main/features/local_agents/backends/expanded-acp';
import type { LocalEvent } from '../../../../src/main/features/local_agents/backends/base';

const startup = vi.hoisted(() => ({ timeoutMs: undefined as number | undefined }));
vi.mock('../../../../src/main/features/local_agents/backends/base', async importOriginal => {
  const real = await importOriginal<typeof import('../../../../src/main/features/local_agents/backends/base')>();
  return {
    ...real,
    spawnCli: (bin: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) =>
      bin.startsWith('fixture:')
        ? real.spawnCli(process.env.ORKAS_TEST_NODE || process.execPath, ['-e', bin.slice(8), '--', ...args], cwd, env)
        : real.spawnCli(bin, args, cwd, env),
    armCliStartupTimeout: (opts: Parameters<typeof real.armCliStartupTimeout>[0], expire: () => void) =>
      real.armCliStartupTimeout(opts, expire, startup.timeoutMs),
  };
});

it('reports an unready ACP session through the shared startup deadline', async () => {
  const events: LocalEvent[] = [];
  startup.timeoutMs = 750;
  try {
    await kimiBackend.run({ binPath: 'fixture:process.stdin.resume()', cwd: process.cwd(), prompt: 'Run once',
      signal: new AbortController().signal, timeoutMs: 2500, onEvent: event => events.push(event) });
  } finally { startup.timeoutMs = undefined; }
  expect(events.filter(event => event.type === 'done')).toEqual([
    expect.objectContaining({ status: 'timeout', timeoutKind: 'session_start', executionNotStarted: true }),
  ]);
});

it.each(['new', 'resume', 'load', 'gemini-load', 'gemini-auth', 'auth-required', 'init-error', 'session-error', 'prompt-error', 'tool-only', 'cancelled', 'unacknowledged'] as const)(
  'keeps an expanded ACP run scoped across %s', async scenario => {
    const mode = scenario === 'gemini-load' ? 'load' : scenario === 'gemini-auth' ? 'auth-required' : scenario;
    const events: LocalEvent[] = [];
    const program = String.raw`
      const mode = ${JSON.stringify(mode)};
      const assert = require('node:assert/strict');
      const send = record => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...record}) + '\n');
      process.stderr.write('Error: HTTP 401 CLI diagnostic only\n');
      let opened = false;
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write('null\n');
          if (mode === 'init-error') {
            send({id:msg.id,error:{code:-32603,message:'Native ' + mode}});
            return;
          }
          if (mode !== 'unacknowledged') send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{
            loadSession:true, sessionCapabilities:mode === 'resume' ? {resume:{}} : {}
          }}});
        } else if (msg.method.startsWith('session/') && ['new','resume','load'].includes(msg.method.split('/')[1])) {
          assert.equal(msg.method, 'session/' + (mode === 'resume' || mode === 'load' ? mode : 'new'));
          assert.deepEqual(msg.params.mcpServers, [{name:'orkas',command:'bridge-node',args:['bridge.cjs'],env:[]}]);
          if (mode === 'auth-required') {
            send({id:msg.id,error:{code:-32000,message:'Private upstream detail'}});
            return;
          }
          if (mode === 'session-error') {
            send({id:msg.id,error:{code:-32603,message:'Native ' + mode}});
            return;
          }
          if (mode === 'load') send({method:'session/update',params:{sessionId:'bound',update:{sessionUpdate:'agent_message_chunk',content:{text:'Old reply'}}}});
          opened = true;
          send({id:msg.id,result:mode === 'resume' || mode === 'load' ? {} : {sessionId:'bound'}});
        } else if (msg.method === 'session/prompt') {
          assert.equal(opened, true);
          assert.equal(msg.params.sessionId, 'bound');
          if (mode === 'prompt-error') {
            send({id:msg.id,error:{code:-32603,message:'Native ' + mode}});
            return;
          }
          send({method:'session/update',params:{sessionId:'another',update:{sessionUpdate:'agent_message_chunk',content:{text:'Foreign reply'}}}});
          send({method:'session/update',params:{sessionId:'bound',update:{sessionUpdate:'agent_message_chunk',content:{text:'Current reply'}}}});
          if (mode === 'tool-only') send({method:'session/update',params:{sessionId:'bound',update:{
            sessionUpdate:'tool_call',toolCallId:'last-tool',title:'Read inputs'
          }}});
          send({id:msg.id,result:{stopReason:mode === 'cancelled' ? 'cancelled' : 'end_turn'}});
        }
      });
    `;
    const resumes = mode === 'resume' || mode === 'load';
    const gemini = scenario === 'gemini-load' || scenario === 'gemini-auth';
    const backend = gemini ? geminiBackend : resumes ? mcodeBackend : makeAcpBackend({
      logName: 'local-agents:test-expanded-acp', argv: ['-e', program],
      clientName: 'orkas-test', cliName: 'Test CLI', resume: 'negotiated',
    });
    await backend.run({
      binPath: gemini || resumes ? `fixture:${program}` : process.env.ORKAS_TEST_NODE || process.execPath,
      cwd: process.cwd(), prompt: 'Continue the task',
      signal: new AbortController().signal, timeoutMs: mode === 'unacknowledged' ? 800 : 3000,
      resumeSessionId: resumes ? 'bound' : undefined,
      bridge: { server: { command: 'bridge-node', args: ['bridge.cjs'], env: {} }, mcpConfigPath: 'run-local.json' },
      onEvent: event => events.push(event),
    });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.filter(event => event.type === 'stderr-line')).toEqual([]);
    if (mode === 'auth-required') {
      expect(events.at(-1)).toMatchObject({ status: 'failed' });
      if (scenario === 'gemini-auth') expect(events.at(-1)?.error).toContain('Gemini CLI');
      expect(JSON.stringify(events.filter(event => event.type !== 'process-info'))).not.toContain('Private upstream detail');
    } else if (mode === 'init-error' || mode === 'session-error' || mode === 'prompt-error') {
      expect(events.at(-1)).toMatchObject({ status: 'failed', nativeError: 'Native ' + mode });
    } else if (mode === 'unacknowledged') {
      expect(events.at(-1)).toMatchObject({ status: 'timeout', output: '' });
    } else if (mode === 'tool-only' || mode === 'cancelled') {
      expect(events.filter(event => event.type === 'commentary-finalized')).toEqual([
        { type: 'commentary-finalized', text: 'Current reply' },
      ]);
      expect(events.at(-1)).toMatchObject({ status: mode === 'cancelled' ? 'cancelled' : 'completed', output: '' });
    } else {
      expect(events.at(-1)).toMatchObject({ status: 'completed', sessionId: 'bound', output: 'Current reply' });
    }
    if (['init-error', 'session-error', 'prompt-error', 'auth-required'].includes(mode)) {
      expect(events.at(-1)?.stderrTail).toContain('CLI diagnostic only');
    } else if (mode !== 'unacknowledged') {
      expect(events.at(-1)).not.toHaveProperty('stderrTail');
    }
  },
);

it.each([kimiBackend, dshBackend, traecliBackend, copilotBackend, cursorBackend, antigravityBackend, mcodeBackend, geminiBackend])(
  'retains a bounded terminal diagnostic when an expanded CLI exits before its protocol result (%#)', async backend => {
    const events: LocalEvent[] = [];
    await backend.run({
      binPath: `fixture:process.stderr.write('x'.repeat(70000) + '\\nNo inference provider configured.\\n', () => process.exit(17))`,
      cwd: process.cwd(), prompt: 'Finish the task', signal: new AbortController().signal,
      timeoutMs: 3000, onEvent: event => events.push(event),
    });
    const done = events.filter(event => event.type === 'done');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ status: 'failed', error: 'cli exited with code 17' });
    expect(String(done[0].stderrTail ?? '').length).toBeLessThanOrEqual(64 * 1024);
    expect(done[0].stderrTail).toMatch(/No inference provider configured\.\n$/);
    expect(events.some(event => event.type === 'stderr-line' || event.type === 'raw-line')).toBe(false);
  },
);

it.each([
  { vendor: 'Kimi', backend: kimiBackend, args: ['acp'] },
  { vendor: 'DSH', backend: dshBackend, args: ['--profile', 'acp'] },
  { vendor: 'TraeCode', backend: traecliBackend, args: ['acp', 'serve'] },
  { vendor: 'Copilot', backend: copilotBackend, args: ['--acp', '--stdio'] },
  { vendor: 'Cursor', backend: cursorBackend, args: ['acp'] },
  { vendor: 'Antigravity', backend: antigravityBackend, args: ['acp'] },
  { vendor: 'MiniMax Code', backend: mcodeBackend, args: ['acp'] },
  { vendor: 'Gemini CLI', backend: geminiBackend, args: ['--acp'] },
])('launches $vendor in its native ACP mode and honors denial', async ({ backend, args }) => {
  const fixture = String.raw`
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(1), ${JSON.stringify(args)});
    const send = row => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...row}) + '\n');
    let prompt;
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params,result} = JSON.parse(line);
      if (method === 'initialize') send({id,result:{protocolVersion:1}});
      if (method === 'session/new') send({id,result:{sessionId:'vendor-task'}});
      if (method === 'session/prompt') {
        prompt = id;
        const update = update => send({method:'session/update',params:{sessionId:'vendor-task',update}});
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Read the project.'}});
        update({sessionUpdate:'tool_call',toolCallId:'read',title:'Read project',kind:'read'});
        update({sessionUpdate:'tool_call_update',toolCallId:'read',status:'completed'});
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Check the proposed change.'}});
        update({sessionUpdate:'tool_call',toolCallId:'edit',title:'Edit fixture',kind:'edit'});
        send({id:'approval',method:'session/request_permission',params:{
          sessionId:'vendor-task',toolCall:{kind:'edit',title:'Write fixture'},
          options:[{kind:'allow_once',optionId:'allow-once'},{kind:'reject_once',optionId:'reject-once'}]
        }});
      }
      if (id === 'approval') {
        assert.deepEqual(result,{outcome:{outcome:'selected',optionId:'reject-once'}});
        send({method:'session/update',params:{sessionId:'vendor-task',update:{
          sessionUpdate:'agent_message_chunk',content:{text:'The edit was declined'}
        }}});
        send({id:prompt,result:{stopReason:'end_turn'}});
      }
    });
  `;
  const events: LocalEvent[] = [];
  const deny = vi.fn(async () => 'deny' as const);
  await backend.run({
    binPath: 'fixture:' + fixture, cwd: process.cwd(), prompt: 'Change the fixture',
    permissionPolicy: 'inherit', requestPermission: deny,
    signal: new AbortController().signal, timeoutMs: 2500,
    onEvent: event => events.push(event),
  });
  expect(deny).toHaveBeenCalledWith(expect.objectContaining({ tool: 'edit', description: 'Write fixture' }));
  expect(events.filter(event => event.type === 'stderr-line')).toEqual([]);
  expect(events.filter(event => event.type === 'commentary-finalized' || (event.type === 'tool-event' && event.phase === 'use')))
    .toMatchObject([
      { type: 'commentary-finalized', text: 'Read the project.' }, { type: 'tool-event', callId: 'read' },
      { type: 'commentary-finalized', text: 'Check the proposed change.' }, { type: 'tool-event', callId: 'edit' },
    ]);
  expect(events.at(-1)).toMatchObject({ status: 'completed', output: 'The edit was declined' });
});
