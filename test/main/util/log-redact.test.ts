import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactPaths } from '../../../src/main/util/redact';
import {
  fileToolBuildRef,
  logErrorRef,
  logErrorSummary,
  logPathRef,
  logPathRefs,
  maskId,
  safeUrlAction,
  sanitizeLogText,
} from '../../../src/main/util/log-redact';

describe('log-redact', () => {
  it('retains actionable closed diagnostics without changing legacy summaries', () => {
    const error = Object.assign(new SyntaxError('sampling private-configuration'), { code: 'EACCES', statusCode: 503 });
    const legacy = logErrorSummary(error);
    const closed = logErrorSummary(error, { closed: true });
    expect(closed).toEqual({ error_type: 'SyntaxError', error_code: 'EACCES', status: 503,
      message_hash: legacy.message_hash, message_chars: legacy.message_chars });
    expect(legacy).toMatchObject({ name: 'SyntaxError', code: 'EACCES', status: 503 });
    expect(logErrorSummary(Object.assign(new Error(error.message), { code: 'ENOENT' }), { closed: true }))
      .toMatchObject({ error_type: 'Error', error_code: 'ENOENT', message_hash: closed.message_hash });
    expect(JSON.stringify(closed)).not.toMatch(/sampling|private-configuration/);
  });

  it.each([0, 99, 600, '503'])('rejects non-HTTP status %s and arbitrary exception identifiers', status => {
    const error = { name: 'TaskTurnError', code: 'sampling_failed', status, message: 'private payload' };
    expect(logErrorSummary(error, { closed: true })).toEqual({ error_type: 'exception', error_code: 'operation_failed',
      message_hash: expect.stringMatching(/^[a-f0-9]{12}$/), message_chars: 15 });
  });

  it('tolerates throwing getters without invoking arbitrary exception coercion in closed diagnostics', () => {
    const error = { get name() { throw new Error('private'); }, code: { toString() { throw new Error('private'); } },
      get message() { throw new Error('private'); }, status: 599 };
    expect(logErrorSummary(error, { closed: true })).toMatchObject({ error_type: 'exception', error_code: 'operation_failed', status: 599, message_chars: 0 });
  });


  it('summarizes local and legacy cloud paths without exposing filenames or ids', () => {
    const ref = logPathRef('cloud/chats/private-conversation-title.jsonl');
    expect(ref).toMatchObject({ domain: 'chats', depth: 3, ext: '.jsonl' });
    expect(ref.path_hash).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(ref)).not.toContain('private-conversation-title');
    const refs = logPathRefs([
      'local/config/private-connector-name.json',
      'cloud/agents/agent-secret-name/agent.json',
    ]);
    expect(refs.count).toBe(2);
    expect(JSON.stringify(refs)).not.toContain('private-connector-name');
    expect(JSON.stringify(refs)).not.toContain('agent-secret-name');
    const relative = logPathRef('private-filename.md');
    expect(relative).toMatchObject({ domain: 'relative', ext: '.md' });
    expect(JSON.stringify(relative)).not.toContain('private-filename');
  });

  it('identifies different file-tool builds without logging source bytes or inventing a partial build id', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-tool-build-'));
    const sources = [
      'src/main/model/core-agent/file-tools.ts', 'src/main/model/core-agent/local-tools.ts',
      'src/main/model/core-agent/read-tracker.ts', 'src/core-agent/src/tools/apply-patch.ts',
      'src/core-agent/src/tools/file-diagnostics.ts', 'src/core-agent/src/tools/base.ts',
      'src/core-agent/src/agent/runner.ts',
    ];
    try {
      for (const file of sources) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'synthetic private source');
      }
      const first = fileToolBuildRef(root);
      expect(first).toMatchObject({ status: 'complete', source_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(fileToolBuildRef(root)).toEqual(first);
      fs.appendFileSync(path.join(root, sources[0]), ' changed');
      expect(fileToolBuildRef(root).source_hash).not.toBe(first.source_hash);
      fs.unlinkSync(path.join(root, sources[1]));
      const incomplete = fileToolBuildRef(root);
      expect(incomplete).toEqual({ status: 'incomplete', unavailable_sources: 1 });
      expect(JSON.stringify([first, incomplete])).not.toContain(root);
      expect(JSON.stringify([first, incomplete])).not.toContain('private');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('masks opaque account and local ids while preserving anonymous', () => {
    expect(maskId('anonymous')).toBe('anonymous');
    expect(maskId('7242')).toBe('72***42');
    expect(maskId('D69540E0-CF31-424C-9318-30231197EA39')).toBe('D695...EA39');
    expect(maskId('')).toBe('');
  });

  it('strips query and hash secrets from URLs', () => {
    expect(safeUrlAction('app://auth/callback?exchange_code=secret&state=s')).toBe('app://auth/callback');
    expect(safeUrlAction('https://orkas.ai/views/login/login.html#d=device&state=s')).toBe('https://orkas.ai/views/login/login.html');
  });

  it('does not echo non-url arguments such as local paths', () => {
    expect(safeUrlAction('/Users/test/Orkas?token=secret')).toBe('<non-url>');
  });

  it('summarizes errors without logging message text', () => {
    const summary = logErrorSummary(new Error('private prompt fragment sk-secret1234567890'));

    expect(summary).toEqual(expect.objectContaining({
      name: 'Error',
      message_chars: 'private prompt fragment sk-secret1234567890'.length,
    }));
    expect(summary).toHaveProperty('message_hash');
    expect(JSON.stringify(summary)).not.toContain('private prompt fragment');
    expect(JSON.stringify(summary)).not.toContain('sk-secret1234567890');
  });

  it('redacts private absolute paths in structured error references', () => {
    const ref = logErrorRef(
      new Error("EEXIST: file already exists, mkdir '/Users/test/Private Clips/not-a-directory'"),
    );
    const serialized = JSON.stringify(ref);

    expect(serialized).toContain('<abs-path:');
    expect(serialized).not.toContain('/Users/test');
    expect(serialized).not.toContain('Private Clips');
    expect(serialized).not.toContain('not-a-directory');
  });

  it('keeps malformed Basic authentication private in failed-request diagnostics', () => {
    const value = Buffer.from('synthetic-only').toString('base64');
    const ref = logErrorRef(new Error(`request rejected Authorization: Basic ${value}`));
    expect(ref.message).toBe('request rejected Authorization: Basic ***');
    expect(JSON.stringify(ref)).not.toContain(value);
    expect(sanitizeLogText('falling back to basic retrieval')).toBe('falling back to basic retrieval');
  });

  it('keeps escaped and truncated quoted credentials out of error references', () => {
    const ref = logErrorRef(new Error(String.raw`request failed password="private\" tail" status=401`));
    expect(ref.message).toBe('request failed password=*** status=401');
    expect(sanitizeLogText('request token="unfinished private value\nstatus=401'))
      .toBe('request token=***\nstatus=401');
  });

  it('preserves safe URLs adjacent to cloud paths while redacting secrets', () => {
    const text = sanitizeLogText(
      'failed cloud/agents/abc123/skills/private/SKILL.md via https://example.com/sync/sts?token=secret ghp_abcdefghijklmnopqrstuvwxyz',
    );

    expect(text).toContain('<cloud-path:');
    expect(text).toContain('https://example.com/sync/sts');
    expect(text).toContain('***REDACTED***');
    expect(text).not.toContain('private/SKILL.md');
    expect(text).not.toContain('token=secret');
    expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
  });

  it('hides cloud account paths even when a prompt-derived name contains punctuation or prose words', () => {
    // The account id and the task directory, named after the user's prompt, are both private.
    const uid = '0f8fad5bd9cb469fa165708677289501';
    for (const root of [`/orkas/user-data/${uid}/workspace`, '/scratch/runs']) {
      for (const name of ['plain name', "it's a (draft), v2; final", '生日 for 妈妈']) {
        const file = `${root}/${name}~a1b2/brief.md`;
        for (const error of [
          Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT', path: file }),
          Object.assign(new Error(`EXDEV: cross-device link, rename '/x' -> '${file}'`), { code: 'EXDEV', path: '/x', dest: file }),
        ]) {
          const ref = logErrorRef(error);
          expect(ref.code).toBe(error.code);
          expect(ref.message).toContain('<abs-path:');
          expect(String(ref.message)).toMatch(/^(ENOENT: no such file or directory, open|EXDEV: cross-device link, rename)/);
          for (const secret of [uid, 'plain', 'draft', 'final', '生日', '妈妈', 'brief']) {
            expect(ref.message).not.toContain(secret);
          }
        }
      }
    }
  });

  it('keeps an error message intact when its path field is absent from the text or too short to be private', () => {
    expect(logErrorRef(Object.assign(new Error('read / write failed'), { path: '/' })).message).toBe('read / write failed');
    expect(logErrorRef(Object.assign(new Error('quota exceeded'), { path: '/data/file' })).message).toBe('quota exceeded');
    expect(logErrorRef(Object.assign(new Error('quota exceeded'), { path: 7 })).message).toBe('quota exceeded');
  });

  it('redacts local paths in subprocess stderr tails', () => {
    const out = redactPaths(
      "ffmpeg failed for /Users/user/Private Clips/demo.mov and C:\\Users\\user\\Videos\\secret.mp4",
    );

    expect(out).toContain('<path>');
    expect(out).not.toContain('/Users/user');
    expect(out).not.toContain('user\\Videos');
    expect(out).not.toContain('secret.mp4');
  });
});
