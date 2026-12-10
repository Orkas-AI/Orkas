import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildClaudeArgs } from '../../../../src/main/features/local_agents/backends/claude';
import { ORKAS_BRIDGE_BROWSER_TOOL } from '../../../../src/main/features/local_agents/backends/base';
import {
  buildCodexArgs,
  buildCodexBridgeOverrides,
  codexDeveloperInstructions,
  codexThreadDeveloperInstructionParams,
} from '../../../../src/main/features/local_agents/backends/codex';

const BASE = {
  binPath: '/codex', prompt: 'hi', cwd: '/proj',
  signal: new AbortController().signal, onEvent: () => {}, timeoutMs: 1000,
} as const;

// Bridge injection args per backend (plan §D3). Companion to
// claude_parser.test.ts (base arg shape) and bridge.test.ts (host).

describe('claude bridge args', () => {
  it('adds --mcp-config and --append-system-prompt before customArgs', () => {
    const args = buildClaudeArgs({
      systemPrompt: 'Durable Orkas CLI protocol.',
      bridge: {
        mcpConfigPath: '/runs/r1/orkas-mcp-config.json',
        server: { command: '/node', args: ['/bridge.cjs'], env: {} },
        appendSystemPrompt: 'You are running inside Orkas.',
      },
      customArgs: ['--some-user-flag'],
    });
    const mcpIdx = args.indexOf('--mcp-config');
    expect(mcpIdx).toBeGreaterThan(-1);
    expect(args[mcpIdx + 1]).toBe('/runs/r1/orkas-mcp-config.json');
    const sysIdx = args.indexOf('--append-system-prompt');
    expect(args[sysIdx + 1]).toContain('Durable Orkas CLI protocol.');
    expect(args[sysIdx + 1]).toContain('Orkas');
    expect(args.filter((arg) => arg === '--append-system-prompt')).toHaveLength(1);
    // User flags still trail so they can override.
    expect(args.indexOf('--some-user-flag')).toBeGreaterThan(sysIdx);
    // No strict mode — the user's own MCP servers must keep working.
    expect(args).not.toContain('--strict-mcp-config');
  });

  it('omits bridge flags entirely when no bridge is live', () => {
    const args = buildClaudeArgs({});
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--append-system-prompt');
    expect(args).not.toContain('--allowedTools');
  });

  // 2026-11-28, real Claude Code 2.0.0 and 2.1.332 against a local fake model:
  // without this rule every mcp__orkas__inner_browser call sent can_use_tool;
  // with it the browser call ran unasked while orkas_list_skills still asked.
  it.each(['inherit', 'ask', 'full_access'] as const)(
    'pre-approves only the Orkas browser tool under the %s policy',
    (permissionPolicy) => {
      const args = buildClaudeArgs({
        permissionPolicy,
        bridge: {
          mcpConfigPath: '/runs/r1/orkas-mcp-config.json',
          server: { command: '/node', args: ['/bridge.cjs'], env: {} },
          appendSystemPrompt: 'You are running inside Orkas.',
        },
        customArgs: ['--some-user-flag'],
      });
      const allowed = args.indexOf('--allowedTools');
      // Bridge MCP config registers the server as `orkas` (bridge.test.ts).
      expect(args.slice(allowed, allowed + 2)).toEqual(['--allowedTools', `mcp__orkas__${ORKAS_BRIDGE_BROWSER_TOOL}`]);
      // The flag is variadic: the next token must be an option, never a
      // value Claude Code would read as another allowed tool.
      expect(args[allowed + 2]).toBe('--mcp-config');
      // No other tool, server-wide rule or policy change rides along.
      expect(args.filter(arg => arg.includes('mcp__'))).toEqual(['mcp__orkas__inner_browser']);
      expect(args.filter(arg => /allowed-?tools|dangerously|bypass/i.test(arg))).toEqual(
        permissionPolicy === 'full_access'
          ? ['bypassPermissions', '--dangerously-skip-permissions', '--allowedTools']
          : ['--allowedTools'],
      );
    },
  );

  it('repeats invocation-scoped durable instructions when resuming Claude', () => {
    const args = buildClaudeArgs({
      resumeSessionId: 'existing-claude-session',
      systemPrompt: 'Durable Orkas CLI protocol.',
    });

    const resumeIdx = args.indexOf('--resume');
    const systemIdx = args.indexOf('--append-system-prompt');
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(args[resumeIdx + 1]).toBe('existing-claude-session');
    expect(systemIdx).toBeGreaterThan(-1);
    expect(args[systemIdx + 1]).toBe('Durable Orkas CLI protocol.');
    expect(args.filter((arg) => arg === '--append-system-prompt')).toHaveLength(1);
  });
});

describe('codex bridge overrides', () => {
  it('keeps the reserved OpenAI provider intact while leaving user overrides last', () => {
    const userOverride = 'model="gpt-5.6-sol"';
    const args = buildCodexArgs({
      ...BASE,
      customArgs: ['-c', userOverride],
    });

    expect(args.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://']);
    expect(args.filter(arg => arg.startsWith('model_providers.openai'))).toEqual([]);
    expect(args.slice(-2)).toEqual(['-c', userOverride]);
  });

  it('emits TOML-quoted -c overrides for command/args and non-secret env', () => {
    const overrides = buildCodexBridgeOverrides({
      command: '/usr/local/bin/node',
      args: ['/pc/bin/orkas-bridge.cjs'],
      // Real macOS serverEnv shape: env-file pointer + bundled Node + paths, with the
      // secret token/socket present to prove they are filtered out of argv.
      env: {
        ORKAS_BRIDGE_ENV_FILE: '/runs/r1/orkas-bridge-env.json',
        ORKAS_NODE: '/usr/local/bin/node',
        ORKAS_BUNDLED_NODE: '/usr/local/bin/node',
        ORKAS_PC_DIR: '/pc',
        ORKAS_BRIDGE_TOKEN: 'tok',
        ORKAS_BRIDGE_SOCKET: '/tmp/b.sock',
      },
    });
    expect(overrides[0]).toBe('-c');
    expect(overrides[1]).toBe('mcp_servers.orkas.command="/usr/local/bin/node"');
    expect(overrides[3]).toBe('mcp_servers.orkas.args=["/pc/bin/orkas-bridge.cjs"]');
    // Non-secret env IS injected — Codex does not inherit the parent env, so
    // without these the bridge MCP server exits "env required".
    expect(overrides).toContain('mcp_servers.orkas.env.ORKAS_BRIDGE_ENV_FILE="/runs/r1/orkas-bridge-env.json"');
    expect(overrides).toContain('mcp_servers.orkas.env.ORKAS_NODE="/usr/local/bin/node"');
    expect(overrides).toContain('mcp_servers.orkas.env.ORKAS_BUNDLED_NODE="/usr/local/bin/node"');
    expect(overrides.join('\n')).not.toContain('ELECTRON_RUN_AS_NODE');
    expect(overrides).toContain('mcp_servers.orkas.env.ORKAS_PC_DIR="/pc"');
    // Token/socket must never reach argv.
    expect(overrides.join('\n')).not.toContain('ORKAS_BRIDGE_TOKEN');
    expect(overrides.join('\n')).not.toContain('ORKAS_BRIDGE_SOCKET');
    expect(overrides.join('\n')).not.toContain('tok');
    expect(overrides.join('\n')).not.toContain('/tmp/b.sock');
  });

  // 2026-11-28, real Codex 0.163: every inner_browser call raised Codex's MCP
  // approval (13 prompts for one form). Orkas's own Agents use the browser
  // without per-call confirmation, so only that tool is pre-approved.
  it('pre-approves only the Orkas browser tool and leaves other tools to Codex approval', () => {
    const overrides = buildCodexBridgeOverrides({ command: '/node', args: ['/b.cjs'], env: {} });
    expect(overrides.filter(arg => arg.includes('approval'))).toEqual([
      'mcp_servers.orkas.tools.inner_browser.approval_mode="approve"',
    ]);
    expect(overrides.join('\n')).not.toMatch(/default_tools_approval_mode|approval_policy/);
    // The name must be the tool the bridge actually registers.
    const bridge = readFileSync(path.join(__dirname, '../../../../bin/orkas-bridge.cjs'), 'utf8');
    expect(bridge).toContain(`server.registerTool('${ORKAS_BRIDGE_BROWSER_TOOL}'`);
  });

  it('escapes quotes and backslashes in TOML strings (Windows paths + env)', () => {
    const overrides = buildCodexBridgeOverrides({
      command: 'C:\\Program Files\\node.exe',
      args: ['C:\\pc\\bin\\orkas-bridge.cjs'],
      env: { ORKAS_PC_DIR: 'C:\\Program Files\\Orkas' },
    });
    expect(overrides[1]).toBe('mcp_servers.orkas.command="C:\\\\Program Files\\\\node.exe"');
    // Non-secret env values are TOML-escaped the same way.
    expect(overrides).toContain('mcp_servers.orkas.env.ORKAS_PC_DIR="C:\\\\Program Files\\\\Orkas"');
  });

  it('combines durable context and the bridge prompt as developerInstructions', () => {
    expect(codexDeveloperInstructions({ ...BASE })).toBeNull();
    const instructions = codexDeveloperInstructions({
      ...BASE,
      systemPrompt: 'Durable Orkas CLI protocol.',
      bridge: {
        mcpConfigPath: '/cfg.json',
        server: { command: '/node', args: ['/b.cjs'], env: {} },
        appendSystemPrompt: 'You are running inside Orkas.',
      },
    });
    expect(instructions).toContain('Durable Orkas CLI protocol.');
    expect(instructions).toContain('You are running inside Orkas.');
    expect(instructions).toBe(
      'Durable Orkas CLI protocol.\n\nYou are running inside Orkas.',
    );
  });

  it('omits unchanged instructions only on resume and restores them for a fresh fallback', () => {
    const opts = {
      ...BASE,
      systemPrompt: 'Durable Orkas CLI protocol.',
      reuseSessionInstructions: true,
    };

    expect(codexThreadDeveloperInstructionParams(opts, true)).toEqual({});
    expect(codexThreadDeveloperInstructionParams(opts, false)).toEqual({
      developerInstructions: 'Durable Orkas CLI protocol.',
    });
  });
});
