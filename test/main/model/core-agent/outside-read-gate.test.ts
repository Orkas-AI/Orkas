import { beforeEach, expect, it, vi } from 'vitest';

const mode = vi.hoisted(() => ({ outside: true, ask: true }));

vi.mock('../../../../src/main/util/path-sandbox', () => ({
  isPathAllowed: (file: string, roots: string[]) => roots.some(root => file.startsWith(root + '/')),
  resolveSandboxRoot: (file: string) => file === '/material/selection' ? '/material/target'
    : file === '/workspace/alias.pdf' ? '/workspace/.ssh/document.pdf' : file,
}));
vi.mock('../../../../src/main/features/permissions', () => ({
  localAccessAllowsOutsideWorkspace: () => mode.outside,
  localAccessRequiresSensitiveApproval: () => mode.ask,
}));
vi.mock('../../../../src/main/features/local_access_policy', () => ({
  sensitivePathReasons: (name: string) =>
    name === '/material/target' || name.includes('/.ssh/') ? ['sensitive_path'] : [],
  locationOnlyRead: () => undefined,
}));
vi.mock('../../../../src/main/model/core-agent/bash-permissions', () => ({
  requestBashDecision: vi.fn().mockResolvedValue('deny'),
}));

import { gateOutsideRead } from '../../../../src/main/model/core-agent/outside-read-gate';
import { requestBashDecision } from '../../../../src/main/model/core-agent/bash-permissions';

beforeEach(() => {
  mode.outside = true;
  mode.ask = true;
  vi.mocked(requestBashDecision).mockClear();
});

it('uses the sensitivity of the resolved outside file for the approval decision', async () => {
  const result = await gateOutsideRead({
    userId: 'review-user', operation: 'office_read', abs: '/material/selection', roots: ['/workspace'],
  });
  expect(requestBashDecision).toHaveBeenCalledWith(expect.objectContaining({
    subject: '/material/target', reasons: ['sensitive_path'],
  }));
  expect(result).toMatchObject({ ok: false, code: 'E_SENSITIVE_PATH_DENIED' });
});

it.each([true, false])('checks both in-scope paths and their real targets when outside access is %s', async outside => {
  mode.outside = outside;
  for (const abs of ['/workspace/.ssh/document.pdf', '/workspace/alias.pdf']) {
    await expect(gateOutsideRead({ userId: 'review-user', roots: ['/workspace'], abs, operation: 'pdf_read' }))
      .resolves.toMatchObject({ ok: false, code: 'E_SENSITIVE_PATH_DENIED' });
  }
  expect(requestBashDecision).toHaveBeenCalledTimes(2);
  expect(requestBashDecision).toHaveBeenLastCalledWith(expect.objectContaining({
    subject: '/workspace/.ssh/document.pdf', taskTarget: '/workspace/.ssh/document.pdf',
  }));
});

it('refuses a known out-of-scope path without asking in Cautious and does not ask for an ordinary in-scope file', async () => {
  mode.outside = false;
  const request = (abs: string) => gateOutsideRead({ userId: 'review-user', roots: ['/workspace'], abs, operation: 'pdf_read' });
  await expect(request('/material/selection')).resolves.toMatchObject({ ok: false, code: 'E_PATH_OUT_OF_SCOPE' });
  await expect(request('/workspace/manual.pdf')).resolves.toEqual({ ok: true });
  expect(requestBashDecision).not.toHaveBeenCalled();
});

it('defers sensitive access without asking during a noninteractive preflight', async () => {
  for (const abs of ['/workspace/.ssh/document.pdf', '/workspace/alias.pdf']) {
    const result = await gateOutsideRead({ userId: 'review-user', roots: ['/workspace'], abs,
      operation: 'create_pptx', allowPrompt: false });
    expect(result.ok).toBe(false);
  }
  expect(requestBashDecision).not.toHaveBeenCalled();
  await expect(gateOutsideRead({ userId: 'review-user', roots: ['/workspace'], abs: '/workspace/manual.pdf',
    operation: 'create_pptx', allowPrompt: false })).resolves.toEqual({ ok: true });
});
