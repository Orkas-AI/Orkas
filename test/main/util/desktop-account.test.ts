import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let prevWs: string | undefined;
const LOCAL_UID = 'u-local-active';

async function load() {
  const users = await import('../../../src/main/features/users');
  const paths = await import('../../../src/main/paths');
  const { commonHeaders } = await import('../../../src/main/features/api_common');
  return { users, paths, commonHeaders };
}

async function loadLocalProfile() {
  const loaded = await load();
  loaded.users.activateUser(LOCAL_UID);
  return loaded;
}

function failure(fn: () => unknown): { code?: string; message: string } | null {
  try {
    fn();
    return null;
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-desktop-account-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(async () => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('desktop account and workspace', () => {
  it('keeps the active local profile and workspace paths without account headers', async () => {
    const { users, paths, commonHeaders } = await loadLocalProfile();

    expect(users.hasActiveUser()).toBe(true);
    expect(users.getActiveUserId()).toBe(LOCAL_UID);
    expect(commonHeaders()).not.toHaveProperty('session_id');
    expect(commonHeaders()).not.toHaveProperty('user_id');
    expect(paths.userRoot(LOCAL_UID)).toBe(path.join(tmpDir, LOCAL_UID));
    expect(paths.userLocalConfigDir(LOCAL_UID)).toBe(path.join(tmpDir, LOCAL_UID, 'local', 'config'));
    expect(paths.defaultUserWorkspace(LOCAL_UID)).toBe(paths.DEFAULT_USER_WORKSPACE);
    expect(paths.videoSegmentCacheRoot(LOCAL_UID)).toBe(path.join(tmpDir, LOCAL_UID, 'local', 'video_studio', 'segment_cache'));
    expect(paths.DEFAULT_USER_WORKSPACE).toBe(path.join(tmpDir, '..', 'userWorkSpace'));
    expect(users.isAnonymousLocalId()).toBe(false);
  });

  it('keeps the pre-activation failure and anonymous distribution headers', async () => {
    const { users, commonHeaders } = await load();

    expect(users.hasActiveUser()).toBe(false);
    const before = failure(() => users.getActiveUserId());
    expect(before?.message).toMatch(/no active user/);
    expect(before?.code).toBeUndefined();

    expect(commonHeaders()).toMatchObject({ 'Orkas-Channel': 'open' });
    users.activateUser(LOCAL_UID);
    expect(commonHeaders()).not.toHaveProperty('Orkas-Device-Id');
  });
});
