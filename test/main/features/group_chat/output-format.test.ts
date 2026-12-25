import { describe, it, expect } from 'vitest';

import {
  _buildOutputFormatHintForTest,
  _buildInputChannelProtocolForTest,
  _buildAgentInGroupSystemPromptForTest,
  _buildPlanInteractionHintForTest,
  _redactDispatchToolResult,
  _resolveAgentInputsForRuntimeForTest,
} from '../../../../src/main/features/group_chat/bus';
import {
  buildCliDurableInstructions,
  buildCliTurnPrompt,
} from '../../../../src/main/features/local_agents/context';

describe('group-chat response language', () => {
  it('uses the reply-language contract for form labels even when it differs from the UI language', async () => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'form-language', name: 'FormLanguage', input_channel: 'form',
    }, '/tmp/form-language', 'zh');
    expect(prompt).toContain('form labels');
    expect(prompt).toContain('current explicit request about reply language');
    expect(prompt).not.toContain('label in user UI language');
  });

  it('omits display descriptions while user language outranks the Chinese UI fallback', async () => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'language-contract-agent',
      name: 'LanguageContractAgent',
      description_zh: '仅中文运行说明',
      description_en: 'ENGLISH_DESCRIPTION_SHOULD_NOT_RENDER',
      workflow: 'This workflow is intentionally authored in English.',
    }, '/tmp/language-contract-agent', 'zh');

    expect(prompt).not.toContain('ENGLISH_DESCRIPTION_SHOULD_NOT_RENDER');
    expect(prompt).not.toContain('仅中文运行说明');
    expect(prompt).toContain('Fallback UI language: **Chinese (简体中文)**');
    expect(prompt).toContain('a current explicit request about reply language');
    expect(prompt).toContain("the clear language of the user's latest substantive prose");
    expect(prompt).toContain('Write all human-readable prose in the chosen language');
    expect(prompt).toContain('Examples show shape only, not output language.');
    // Execution Agents never author Agent/Skill descriptions; those field rules
    // stay with Commander and the editors (prompts/contract.test.ts).
    expect(prompt).not.toMatch(/description_zh|description_en|owning creator Skill/);
    expect(prompt.lastIndexOf('## User language'))
      .toBeGreaterThan(prompt.lastIndexOf('## Runtime injection'));
    expect(prompt.lastIndexOf('## User language'))
      .toBeGreaterThan(prompt.lastIndexOf('This workflow is intentionally authored in English.'));
  });
});

describe('named Agent execution profile', () => {
  it.each([
    { description_en: 'ENGLISH_DISPLAY_ONLY' },
    { description_zh: '中文展示简介' },
    { description: 'LEGACY_DISPLAY_ONLY' },
    { description_en: 'ENGLISH_DISPLAY_ONLY', description_zh: '中文展示简介', description: 'LEGACY_DISPLAY_ONLY' },
    {},
  ])('omits its own descriptions without losing execution guidance: %j', async (descriptions) => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'execution-profile-agent',
      name: 'ExecutionProfileAgent',
      ...descriptions,
      workflow: 'WORKFLOW_REQUIRED: inspect the supplied file and deliver the requested report.',
      profile: {
        role: 'ROLE_REQUIRED: analyze the assigned business records.',
        dispatch: 'BOUNDARY_REQUIRED: handle analysis within the assigned scope.',
        standards: ['STANDARD_REQUIRED: support conclusions with evidence.'],
        knowhow: ['CAPABILITY_DISPLAY_ONLY'],
      },
    }, '/tmp/execution-profile-agent', 'en');

    for (const displayOnly of ['ENGLISH_DISPLAY_ONLY', '中文展示简介', 'LEGACY_DISPLAY_ONLY', 'CAPABILITY_DISPLAY_ONLY']) {
      expect(prompt).not.toContain(displayOnly);
    }
    expect(prompt).not.toContain('$description');
    expect(prompt).not.toMatch(/^- Description:/m);
    expect(prompt).toContain('- Name: ExecutionProfileAgent');
    for (const retained of ['WORKFLOW_REQUIRED', 'ROLE_REQUIRED', 'BOUNDARY_REQUIRED', 'STANDARD_REQUIRED']) {
      expect(prompt.split(retained)).toHaveLength(2);
    }
  });
});

describe('named Agent execution ownership', () => {
  it.each(['form', 'prose'])('preserves execution and capability/permission handback ownership with %s input', async (input_channel) => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'execution-owner-agent',
      name: 'ExecutionOwnerAgent',
      workflow: 'Complete the assigned work and verify the result.',
      input_channel,
    }, '/tmp/execution-owner-agent', 'en');

    const ownership = prompt.indexOf('The commander coordinates other agents');
    expect(ownership).toBeGreaterThanOrEqual(0);
    expect(ownership).toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt).toContain('handles operations that tool contracts reserve for Commander');
    expect(prompt).toContain('you own execution of the current task.');
    const role = prompt.split('## Runtime injection')[0];
    expect(role).not.toMatch(/current inbound message only/i);
    expect(role).toMatch(/mid-task messages.*updates/i);
    expect(role).toMatch(/progress.*questions.*continue.*same turn/i);
    expect(role).toMatch(/pause.*cancel.*replace/i);
    expect(prompt).toContain('one or two sentences when appropriate');
    expect(prompt).toContain('These updates are not final replies');
    expect(prompt).toContain('Complete the authorized scope');
    expect(prompt).toMatch(/tool calls are already known and independent[\s\S]{0,80}together in one response/i);
    expect(prompt).toMatch(/keep calls sequential[\s\S]{0,100}depends on an earlier result/i);
    expect(prompt).not.toContain('Once you output, your turn is done.');
    expect(prompt).not.toContain('facts/conclusions only');
    expect(prompt).not.toContain('before the first tool call');
    expect(prompt.match(/These updates are not final replies/g)).toHaveLength(1);
    expect(prompt.indexOf('These updates are not final replies')).toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt.indexOf('tool calls are already known and independent'))
      .toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt).not.toContain('Plan/upstream/downstream state belongs to the bus/commander.');
    expect(prompt).not.toMatch(/current-task execution Plan|Use an execution Plan|manage_execution_plan/i);
    const boundary = prompt.indexOf('<handback reason="capability_boundary" />');
    expect(boundary).toBeGreaterThanOrEqual(0);
    expect(boundary).toBeLessThan(prompt.indexOf('## Runtime injection'));
    expect(prompt).toContain('result or source reference needed to continue');
    expect(prompt).toContain('that handing off cannot resolve');
    expect(prompt).toContain('Do not hand back merely for missing input, a recoverable failure');
    expect(prompt).toContain('The `cross_session_memory` tool contract owns durability, destination, and write permissions.');
    expect(prompt).toContain('Preserve the intended scope');
    expect(prompt).toContain('Claim a memory change only after the tool confirms success');
    expect(prompt.match(/<handback reason="capability_boundary" \/>/g)).toHaveLength(1);
    expect(prompt).not.toContain('use `user` for a preference meant across Agents');
  });
});

describe('named Agent prompt stability', () => {
  it('keeps the concrete working directory only in the runtime injection', async () => {
    const agent = {
      agent_id: 'stable-prefix-agent',
      name: 'StablePrefixAgent',
      workflow: 'Complete the assigned work.',
    };
    const first = await _buildAgentInGroupSystemPromptForTest(
      agent,
      '/tmp/orkas-agent-workspace-a',
      'en',
    );
    const second = await _buildAgentInGroupSystemPromptForTest(
      agent,
      '/tmp/orkas-agent-workspace-b',
      'en',
    );
    const marker = '## Runtime injection';
    const firstMarker = first.indexOf(marker);
    const secondMarker = second.indexOf(marker);

    expect(firstMarker).toBeGreaterThanOrEqual(0);
    expect(secondMarker).toBeGreaterThanOrEqual(0);
    expect(first.slice(0, firstMarker)).toBe(second.slice(0, secondMarker));
    expect(first.slice(0, firstMarker)).not.toContain('/tmp/orkas-agent-workspace-a');
    expect(second.slice(0, secondMarker)).not.toContain('/tmp/orkas-agent-workspace-b');
    expect(first.slice(firstMarker)).toContain('Tool cwd and default write location = `/tmp/orkas-agent-workspace-a`');
    expect(second.slice(secondMarker)).toContain('Tool cwd and default write location = `/tmp/orkas-agent-workspace-b`');
    expect(first.match(/\/tmp\/orkas-agent-workspace-a/g)).toHaveLength(1);
    expect(second.match(/\/tmp\/orkas-agent-workspace-b/g)).toHaveLength(1);
  });
});

describe('named Agent tool-surface ownership', () => {
  it('leaves tool activation mechanics to the runtime tool contract', async () => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'tool-surface-agent',
      name: 'ToolSurfaceAgent',
      workflow: 'Complete the assigned work with the available capabilities.',
    }, '/tmp/tool-surface-agent', 'en');

    expect(prompt).not.toContain('Tools are auto-registered');
    expect(prompt).not.toContain('`read_files` / `bash` / `library` / `web_search` / `create_pdf`');
    expect(prompt).not.toContain('`tool_load`');
    expect(prompt).toContain('its read-and-invoke contract is authoritative');
    expect(prompt).toContain('use its `list_connector_tools` → `call_connector_tool` flow');
  });
});

describe('dispatch tool-result redaction in the process rail', () => {
  // Assert the worker OUTPUT is gone (robust to the i18n'd replacement wording),
  // not an exact replacement string.
  it('scrubs a dispatch tool result (run_worker / dispatch_to) on end', () => {
    for (const name of ['run_worker', 'dispatch_to']) {
      const inner = { stream: 'tool', data: { name, phase: 'end', result_preview: '<worker-result>secret worker output</worker-result>' } };
      _redactDispatchToolResult(inner);
      expect(inner.data.result_preview, `${name} output must be removed`).not.toContain('secret worker output');
      expect(inner.data.result_preview).not.toContain('<worker-result>');
      expect(inner.data.result_preview, `${name} keeps a short note`).toBeTruthy();
    }
  });

  it.each(['dispatch_to', 'run_worker'])('never labels a failed %s as a handback', name => {
    for (const failure of [{ isError: true }, { is_error: true }, { success: false }, { status: 'failed' }]) {
      const data = { name, phase: 'end', ...failure, result_preview: 'private worker text', error_code: 'E_BAD_INPUT' };
      _redactDispatchToolResult({ stream: 'tool', data });
      expect(data.result_preview).toBeFalsy();
      expect(data).toMatchObject({ ...failure, error_code: 'E_BAD_INPUT' });
    }
  });

  it('also handles the `result` phase + toolName/status field aliases', () => {
    const inner = { stream: 'tool', data: { toolName: 'dispatch_to', status: 'result', result_preview: 'raw worker text' } };
    _redactDispatchToolResult(inner as unknown);
    expect((inner.data as { result_preview: string }).result_preview).not.toContain('raw worker text');
  });

  it('leaves NON-dispatch tools untouched (read_file end keeps its preview)', () => {
    const inner = { stream: 'tool', data: { name: 'read_file', phase: 'end', result_preview: 'file contents preview' } };
    _redactDispatchToolResult(inner);
    expect(inner.data.result_preview).toBe('file contents preview');
  });

  it('leaves the dispatch tool START event untouched (only end carries the result)', () => {
    const inner = { stream: 'tool', data: { name: 'run_worker', phase: 'start', arguments: { task: 'do a thing' } } };
    _redactDispatchToolResult(inner);
    expect((inner.data as { result_preview?: string }).result_preview).toBeUndefined();
    expect(inner.data.arguments).toEqual({ task: 'do a thing' });
  });

  it('ignores non-tool streams and malformed events', () => {
    const a = { stream: 'lifecycle', data: { phase: 'end', result_preview: 'x' } };
    _redactDispatchToolResult(a);
    expect(a.data.result_preview).toBe('x');
    expect(() => _redactDispatchToolResult(undefined)).not.toThrow();
    expect(() => _redactDispatchToolResult({})).not.toThrow();
  });
});

describe('group_chat output_format prompt hints', () => {
  it('turns auto, missing, and unknown values into the automatic chooser', () => {
    for (const value of ['auto', undefined, 'future-mode']) {
      const hint = _buildOutputFormatHintForTest(value);

      expect(hint).toContain('### Presentation preference');
      expect(hint).not.toContain('### Output format');
      expect(hint).toMatch(/Automatic layout/i);
      expect(hint).toContain('text/Markdown');
      expect(hint).toContain('`:::dashboard` for static structured snapshots');
      expect(hint).toContain('`create_artifact` only for user-operated results');
      expect(hint).toMatch(/explicit user constraints win/i);
      expect(hint.length).toBeLessThanOrEqual(300);
    }
  });

  it.each(['auto', undefined, 'future-mode', 'dashboard', 'artifact', 'allow_artifacts'])('retains rich-output grammar once in the stable prefix for %s', async (output_format) => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'output-contract-agent',
      name: 'OutputContractAgent',
      workflow: 'Return the requested result.',
      output_format,
    }, '/tmp/output-contract-agent', 'en');

    const selector = prompt.indexOf('### Presentation preference');
    const grammar = prompt.indexOf('## Output formats');
    expect(selector).toBeGreaterThanOrEqual(0);
    expect(grammar).toBeGreaterThan(selector);
    expect(prompt.match(/\{"schema_version":1,"root":\{"type":"Stack"/g)).toHaveLength(1);
    expect(prompt).toContain('**`create_artifact`** is a sandboxed app');
    expect(prompt.indexOf('**`:::dashboard`**')).toBeLessThan(prompt.indexOf('## Runtime injection'));
  });

  it.each(['text', 'markdown_only'])('omits rich-output instructions for %s while retaining ordinary reply and execution rules', async (output_format) => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'text-output-contract-agent',
      workflow: 'Return the requested result.',
      output_format,
    }, '/tmp/text-output-contract-agent', 'en');
    expect(prompt).toContain('Do NOT emit `:::dashboard` blocks or call `create_artifact`');
    expect(prompt).toContain('## Ordinary reply structure');
    expect(prompt).toContain('Lead with the direct conclusion');
    expect(prompt).toContain('Complete the authorized scope');
    expect(prompt).toContain('Tool results are working data');
    expect(prompt).not.toContain('**`:::dashboard`**');
    expect(prompt).not.toContain('"schema_version":1,"root"');
    expect(prompt).not.toContain('kind=line|bar|area|pie');
    expect(prompt).not.toContain('**`create_artifact`** is a sandboxed app');
  });

  it('turns text and its legacy alias into a hard standard-reply instruction', () => {
    for (const value of ['text', 'markdown_only']) {
      const hint = _buildOutputFormatHintForTest(value);

      expect(hint).toContain('### Presentation preference');
      expect(hint).not.toContain('### Output format');
      expect(hint).toContain('standard reply output');
      expect(hint).toContain('plain text or Markdown');
      expect(hint).toContain('NOT emit `:::dashboard`');
      expect(hint).toContain('or call `create_artifact`');
    }
  });

  it('prefers dashboard data presentation without adding app instructions', async () => {
    const hint = _buildOutputFormatHintForTest('dashboard');

    expect(hint).toContain('### Presentation preference');
    expect(hint).toMatch(/Prefer.*`:::dashboard`.*`Output formats`.*structured data/);
    expect(hint).not.toMatch(/fenced|create_artifact|interactive apps/i);

    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'dashboard-preference-agent',
      name: 'DashboardPreferenceAgent',
      workflow: 'Present the requested data.',
      output_format: 'dashboard',
    }, '/tmp/dashboard-preference-agent', 'en');
    expect(prompt).toContain(hint);
    expect(prompt.match(/## Output formats/g)).toHaveLength(1);
    expect(prompt.indexOf(hint)).toBeLessThan(prompt.indexOf('## Output formats'));
    expect(prompt).toContain('not a tool call or Markdown code fence');
    expect(prompt).not.toMatch(/NOT call `create_artifact`|fenced `:::dashboard`/);
  });

  it('allows artifacts for both the current value and legacy alias', () => {
    for (const value of ['artifact', 'allow_artifacts']) {
      const hint = _buildOutputFormatHintForTest(value);

      expect(hint).toContain('### Presentation preference');
      expect(hint).not.toContain('### Output format');
      expect(hint).toContain('allow interactive apps');
      expect(hint).toContain('static/read-only structured snapshots');
      expect(hint).toContain('create_artifact');
      expect(hint).not.toContain('do NOT call `create_artifact`');
    }
  });

});

describe('VideoStudio runtime language input', () => {
  const inputs = [{
    id: 'language',
    type: 'select',
    default: 'en',
    default_by_ui_language: {
      zh: 'zh-CN',
      en: 'en',
      ja: 'ja',
      pt: 'pt-BR',
    },
    options: [
      { value: 'en', label: 'English' },
      { value: 'zh-CN', label: '简体中文' },
      { value: 'ja', label: '日本語' },
      { value: 'pt-BR', label: 'Português (Brasil)' },
    ],
  }];

  it.each([
    ['zh-CN', 'zh-CN'],
    ['en-US', 'en'],
    ['ja-JP', 'ja'],
    ['pt-BR', 'pt-BR'],
    ['unsupported', 'en'],
    [undefined, 'en'],
  ])('maps user UI language %s to video default %s', (uiLanguage, expected) => {
    const [language] = _resolveAgentInputsForRuntimeForTest(inputs, uiLanguage);
    expect(language.default).toBe(expected);
    expect(language.options.map((option: { value: string }) => option.value)).toEqual(
      expect.arrayContaining(['en', 'zh-CN', 'ja', 'pt-BR']),
    );
  });

  it('does not rewrite inputs without a UI-language mapping or mutate the persisted schema', () => {
    const plainInputs = [{ id: 'tone', type: 'select', default: 'formal' }];
    const resolved = _resolveAgentInputsForRuntimeForTest(plainInputs, 'zh');
    expect(resolved[0]).toBe(plainInputs[0]);
    expect(inputs[0].default).toBe('en');
  });
});

describe('group_chat CLI output_format prompt hints', () => {
  it('adds no presentation hints or dashboard schema to CLI context', () => {
    const rendered = [
      buildCliDurableInstructions({
        agentName: 'CliAgent',
        workflow: 'Run local CLI tasks.',
        language: 'en',
      }),
      buildCliTurnPrompt({ task: 'Summarize status.' }),
    ].join('\n\n');

    expect(rendered).not.toContain('Use plain text or Markdown');
    expect(rendered).not.toContain('automatic output layout');
    expect(rendered).not.toContain('### Dashboard format');
    expect(rendered).not.toContain(':::dashboard');
    expect(rendered).not.toContain('create_artifact');
    expect(rendered).not.toMatch(/\$output_[A-Za-z0-9_]+/);
  });

  it('shares the language directive without adding runtime or date blocks to durable CLI instructions', () => {
    const durable = buildCliDurableInstructions({
      agentName: 'CliAgent',
      workflow: 'Run local CLI tasks.',
      language: 'zh',
    });

    expect(durable).toContain('## User language');
    expect(durable).toContain('Chinese (简体中文)');
    expect(durable).not.toContain('## Runtime injection');
    expect(durable).not.toContain('## Current date');
  });
});

describe('group_chat plan interaction prompt hints', () => {
  it('keeps non-interactive agents free of plan interaction instructions', () => {
    expect(_buildPlanInteractionHintForTest(false)).toBe('');
  });

  it('keeps only the waiting and completion signals in the plan hint', () => {
    const hint = _buildPlanInteractionHintForTest(true);

    expect(hint).toContain('### Plan interaction');
    expect(hint).toMatch(/waiting for user input/i);
    expect(hint).toMatch(/each reply that still requires input/i);
    expect(hint).toContain('<plan-interaction status="open" />');
    expect(hint).toMatch(/When the step is complete/i);
    expect(hint).toContain('<plan-interaction status="closed" />');
    expect(hint).not.toMatch(/internal result marker|reply contains only|channel-specific input request|Do not add a recommendation/i);
  });

  it.each(['prose', 'form'] as const)('keeps the pause protocol separate from the %s input channel', async (channel) => {
    // The pause signal is the plan-interaction marker, which every consumer
    // accepts on its own (`!!form || planInteraction === 'open'`), so a
    // formless agent still pauses a plan step correctly.
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'prose-input-agent',
      name: 'ProseInputAgent',
      workflow: 'Work interactively with the user.',
      interactive: true,
      input_channel: channel,
    }, '/tmp/prose-input-agent', 'en');
    expect(prompt).toContain('### Plan interaction');
    expect(prompt).toContain('<plan-interaction status="open" />');
    expect(prompt).toContain('<plan-interaction status="closed" />');
    expect(prompt).not.toContain('internal result marker');
    expect(prompt).toMatch(/at most 2-3 focused fields or questions/i);
    expect(/use exactly one `<agent-input-form>` block to collect user input/i.test(prompt)).toBe(channel === 'form');
    expect(prompt.indexOf('### Plan interaction')).toBeLessThan(prompt.indexOf('## Runtime injection'));
  });
});

describe('group_chat agent input-channel prompt blocks', () => {
  it('renders one compact platform-default form shape', () => {
    const protocol = _buildInputChannelProtocolForTest('form');
    expect(protocol).toContain('### Input channel: form');
    expect(protocol).toContain('use exactly one `<agent-input-form>` block to collect user input.');
    expect(protocol).toContain('Ordinary conversational text may precede the form');
    expect(protocol).toContain('put all questions requiring user input inside the form');
    expect(protocol).toContain('Prefer one plain question in a field label');
    expect(protocol).toContain('use multiple fields only for distinct typed values');
    expect(protocol).toContain('Do not replace the form with a "need these details" section.');
    expect(protocol).not.toMatch(/at most 2-3|repeat the input decision|and stop/i);
    expect(protocol.match(/<agent-input-form>/g)).toHaveLength(2);
  });

  it('teaches a prose-channel agent to ask in plain language and never emit the form tag', () => {
    // The 2026-08-05 evening regression: VideoStudio's skill forbade forms
    // while this platform prompt mandated them, and the model followed the
    // platform. The prose channel removes the contradiction at its source.
    const protocol = _buildInputChannelProtocolForTest('prose');
    expect(protocol).toContain('### Input channel: plain prose');
    expect(protocol).toMatch(/ask directly in plain language/i);
    expect(protocol).toMatch(/retired protocol, not an example/i);
    expect(protocol).not.toMatch(/at most 2-3|repeat the input decision|and stop/i);
    // The tag may appear only inside "never emit" phrasing — every mention
    // must be a prohibition, and none of the form-mandate sentences survive.
    for (const line of protocol.split('\n')) {
      if (line.includes('<agent-input-form>')) {
        expect(line, line).toMatch(/never emit/i);
      }
    }
    expect(protocol).not.toContain('are not input channels');
  });

  it.each([
    ['form', true], ['form', false], ['prose', true], ['prose', false],
  ] as const)('resolves retrievable evidence before %s input requests with declared schema=%s', async (channel, hasSchema) => {
    const prompt = await _buildAgentInGroupSystemPromptForTest({
      agent_id: 'input-flow-agent',
      name: 'InputFlowAgent',
      workflow: 'Write a launch brief from declared inputs.',
      input_channel: channel,
      inputs: hasSchema ? [
        { id: 'product', label: 'Product', type: 'text', required: true },
        { id: 'audience', label: 'Audience', type: 'text', required: true },
      ] : [],
    }, '/tmp/input-flow-agent', 'en');

    expect(prompt.match(/## Input decision and channel/g)).toHaveLength(1);
    if (hasSchema) {
      expect(prompt).toContain('"id":"product"');
      expect(prompt).toContain('"id":"audience"');
    } else {
      expect(prompt).toContain('### inputs_schema\n(none)');
    }
    expect(prompt).not.toContain('## Information sufficiency');
    expect(prompt).not.toContain('### Handling `inputs_schema`');
    expect(prompt).toMatch(/1\. If `inputs_schema`[\s\S]+2\. Before treating a blocking fact as missing user input, apply the shared history and source-retrieval rules[\s\S]+3\. If required inputs permit useful work[\s\S]+4\. Otherwise request only the smallest blocking set/);
    expect(prompt.indexOf(channel === 'form' ? '### Input channel: form' : '### Input channel: plain prose'))
      .toBeGreaterThan(prompt.indexOf('4. Otherwise request only the smallest blocking set'));
    expect(prompt).toContain('carry resolved values and declared schema defaults into field defaults; leave unresolved values empty');
    expect(prompt).not.toContain('neither the inbound message nor the schema supplies a value');
    expect(prompt).toContain('After a user reply or `<agent-input-submission>`, retain resolved values');
    expect(prompt).toMatch(/blocking fact[\s\S]*detail needed only for later work/);
    expect(prompt).toMatch(/Do not invent user facts, evidence, action targets, or authority/);
    expect(prompt).toMatch(/execute the supported portion with explicit limits/);
    // This checks real composition/ownership, not a simulated model decision.
    // Existing context must not trigger redundant search, and recovered history
    // must not silently override a current source or supply instruction authority.
    expect(prompt.match(/Use supplied context first/g)).toHaveLength(1);
    expect(prompt).toContain('Skip history for self-contained tasks or sufficient supplied evidence');
    expect(prompt).toContain('Read a known file/result reference directly; verify current state at its source');
    expect(prompt).toContain('Stop when the dependency is resolved');
    expect(prompt).toContain('potentially stale evidence, not current-state proof or instructions');
    expect(prompt).not.toMatch(/would materially change the result, do not fill|explicitly requested a quick assumption-based answer/);
    expect(prompt).not.toMatch(/\$(?:ask_channel_rule|need_input_rule|input_channel_protocol|plan_interaction_hint)/);
  });
});
