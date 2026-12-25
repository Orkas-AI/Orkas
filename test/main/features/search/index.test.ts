import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { ConnectorInstance } from '../../../../src/main/features/connectors/types';

const searchDiagnosticLog = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => searchDiagnosticLog }));

// index.ts wraps indexer + BM25 scoring + snippet extraction. Each test sets
// ORKAS_WORKSPACE_ROOT then resetModules so the module graph (paths +
// indexer's _cache) is re-created per test.

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  searchDiagnosticLog.info.mockClear(); searchDiagnosticLog.warn.mockClear();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-search-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface TestLibraryHit {
  rel_path: string;
  chunk_idx: number;
  title?: string;
  content: string;
  score: number;
}

function libraryProvider(opts: {
  globalHits?: (userId: string) => TestLibraryHit[];
  projects?: Array<{ project_id: string; name: string }>;
  projectHits?: (userId: string, projectId: string) => TestLibraryHit[];
} = {}) {
  return {
    embedQuery: vi.fn(async () => [1, 0, 0]),
    searchGlobal: vi.fn((userId: string) => opts.globalHits?.(userId) || []),
    listProjects: vi.fn(async () => opts.projects || []),
    searchProject: vi.fn((userId: string, projectId: string) => (
      opts.projectHits?.(userId, projectId) || []
    )),
  };
}

async function loadSearch(provider = libraryProvider()) {
  const search = await import('../../../../src/main/features/search');
  search.__searchTestHooks.setLibraryContentSearchProvider(provider);
  return search;
}

function writeContext(rel: string, body: string): void {
  writeContextFor(TEST_UID, rel, body);
}

function writeContextFor(uid: string, rel: string, body: string): void {
  const full = path.join(tmpDir, uid, 'cloud', 'contexts', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function writeChat(uid: string, cid: string, messages: unknown[]): void {
  const dir = path.join(tmpDir, uid, 'cloud', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${cid}.jsonl`), messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
}

function customConnector(id: string, name: string, extra: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    id, origin: 'custom', display_name: name,
    transport: { kind: 'streamable-http', url: 'https://example.test/mcp' },
    enabled_subtools: null, tools_cache: [], tools_cached_at: 0,
    status: { kind: 'disconnected' },
    created_at: '2026-10-29T00:00:00Z', updated_at: '2026-10-29T00:00:00Z',
    ...extra,
  };
}

describe('search › searchAll', () => {
  it('searches only custom display names, keeps accounts isolated, and returns no credentials or tool schemas', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const excluded = ['transport-only-514ac', 'header-only-514ac', 'access-only-514ac',
      'refresh-only-514ac', 'account-only-514ac', 'tool-only-514ac', 'schema-only-514ac'];
    const custom = customConnector('custom-search-probe', 'Private search connector', {
      transport: { kind: 'streamable-http', url: `https://example.test/${excluded[0]}`, headers: { Authorization: excluded[1] } },
      oauth_grant: { access_token: excluded[2], refresh_token: excluded[3], account_label: excluded[4], expires_at: Date.now() + 60000, token_type: 'Bearer' },
      tools_cache: [{ name: excluded[5], description: excluded[5], input_schema: { description: excluded[6] } }],
    });
    await registry.upsert(TEST_UID, custom);
    // A populated second account rejects active-account fallback, rather than
    // relying on an empty account that could also pass if all search broke.
    await registry.upsert('other-account', customConnector('custom-other', 'Private search second account'));
    const before = registry.load(TEST_UID);
    const provider = libraryProvider();
    const search = await loadSearch(provider);
    const config = await import('../../../../src/main/features/config');
    config.setLanguage('en');
    const found = (await search.searchAll(TEST_UID, 'private search', { scope: 'connector' })).results;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'connector', id: custom.id, name: custom.display_name, source: 'custom' });
    expect(Object.keys(found[0]).sort()).toEqual(['description', 'id', 'kind', 'name', 'score', 'snippet', 'source']);
    for (const text of excluded) {
      expect(JSON.stringify(found)).not.toContain(text);
      expect((await search.searchAll(TEST_UID, text, { scope: 'connector' })).results).toEqual([]);
    }
    expect((await search.searchAll(TEST_UID, custom.id, { scope: 'connector' })).results).toEqual([]);
    expect((await search.searchAll('other-account', 'private search', { scope: 'connector' })).results.map(row => row.id))
      .toEqual(['custom-other']);
    expect(registry.load(TEST_UID)).toEqual(before);
    expect(provider.embedQuery).not.toHaveBeenCalled();
    expect(provider.listProjects).not.toHaveBeenCalled();
  });

  it('finds localized catalog descriptions and resolves hidden aliases to one visible card', async () => {
    const search = await loadSearch();
    const config = await import('../../../../src/main/features/config');
    config.setLanguage('en');
    const github = (await search.searchAll(TEST_UID, 'GitHub', { scope: 'connector' })).results;
    expect(github.filter(row => row.id === 'github')).toHaveLength(1);
    const descriptionHit = (await search.searchAll(TEST_UID, 'repositories, issues, PRs', { scope: 'connector' })).results;
    expect(descriptionHit.find(row => row.id === 'github')?.snippet).toContain('repositories, issues, PRs');
    const lark = (await search.searchAll(TEST_UID, 'Lark', { scope: 'connector' })).results;
    expect(lark.filter(row => row.id === 'feishu')).toHaveLength(1);
    expect(lark.some(row => row.id === 'lark')).toBe(false);
    const i18n = await import('../../../../src/main/i18n');
    config.setLanguage('de');
    expect((await search.searchAll(TEST_UID, 'GitHub', { scope: 'connector' })).results.find(row => row.id === 'github')?.description)
      .toBe(i18n.getRendererTable('de')['connectors.catalog.github.description']);
    // Query the translated text itself: displaying a translated description
    // after an English name hit alone would not prove it was searchable.
    const germanDescription = i18n.getRendererTable('de')['connectors.catalog.github.description'];
    expect((await search.searchAll(TEST_UID, germanDescription, { scope: 'connector' })).results.map(row => row.id))
      .toContain('github');
  });

  it('resolves the requested account locale without changing the active account language', async () => {
    const users = await import('../../../../src/main/features/users');
    const config = await import('../../../../src/main/features/config');
    const i18n = await import('../../../../src/main/i18n');
    users.activateUser('other-account');
    config.setLanguage('de');
    users.activateUser(TEST_UID);
    config.setLanguage('zh');
    const search = await loadSearch();
    const german = i18n.getRendererTable('de')['connectors.catalog.github.description'];
    const found = (await search.searchAll('other-account', german, { scope: 'connector' })).results;
    expect(found.find(row => row.id === 'github')?.description).toBe(german);
    expect(users.getActiveUserId()).toBe(TEST_UID);
    expect(i18n.getCurrentLang()).toBe('zh');
  });

  it('reflects custom connector renames and deletion without stale cached hits', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const custom = customConnector('custom-search-probe', 'Private search connector');
    await registry.upsert(TEST_UID, custom);
    const search = await loadSearch();
    expect((await search.searchAll(TEST_UID, 'private search', { scope: 'connector' })).results).toHaveLength(1);
    await registry.update(TEST_UID, custom.id, inst => ({ ...inst, display_name: 'Renamed private connector' }));
    expect((await search.searchAll(TEST_UID, 'private search', { scope: 'connector' })).results).toEqual([]);
    expect((await search.searchAll(TEST_UID, 'Renamed private', { scope: 'connector' })).results).toHaveLength(1);
    await registry.remove(TEST_UID, custom.id);
    expect((await search.searchAll(TEST_UID, 'Renamed private', { scope: 'connector' })).results).toEqual([]);
  });

  it.each(['automation', 'todo', 'connector'] as const)('honors %s result limits beyond 30 and keeps name queries literal', async kind => {
    const search = await loadSearch();
    const registry = await import('../../../../src/main/features/connectors/registry');
    const autos = await import('../../../../src/main/features/auto_tasks');
    const todos = await import('../../../../src/main/features/project_tasks');
    const count = kind === 'connector' ? 201 : 31;
    const marker = '月末.[审计] "Q4"';
    for (let index = 0; index < count; index++) {
      const name = `${marker} ${String(index).padStart(3, '0')}`;
      if (kind === 'connector') await registry.upsert(TEST_UID, customConnector(`custom-boundary-${index}`, name));
      else if (kind === 'todo') expect((await todos.createTask(TEST_UID, '', { content: name, created_by: 'user' })).ok).toBe(true);
      else expect((await autos.createTask(TEST_UID, {
        title: name, content: 'Read-only search fixture', enabled: false,
        schedule: { type: 'daily', hour: 9, minute: 0 },
      })).ok).toBe(true);
    }
    for (const limit of [1, 30, 31]) {
      const { results } = await search.searchAll(TEST_UID, `  ${marker.toLowerCase()}  `, { scope: kind, limit });
      expect(results).toHaveLength(limit);
      expect(new Set(results.map(row => row.id)).size).toBe(limit);
      expect(results.every(row => row.kind === kind && String(row.name).startsWith(marker))).toBe(true);
    }
    // Regex look-alikes must not broaden a literal user query.
    expect((await search.searchAll(TEST_UID, '月末.*审计', { scope: kind })).results).toEqual([]);
    if (kind === 'connector') {
      for (const limit of [200, 201]) {
        expect((await search.searchAll(TEST_UID, marker, { scope: kind, limit })).results).toHaveLength(200);
      }
    }
  });

  it('finds personal and project automations and to-dos by title/body, including inactive work, without crossing accounts', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const todos = await import('../../../../src/main/features/project_tasks');
    const autos = await import('../../../../src/main/features/auto_tasks');
    const project = await projects.createProject(TEST_UID, 'Launch project');
    if (!project.ok) throw new Error('Project fixture failed');
    const pid = project.project.project_id;
    const globalTodo = await todos.createTask(TEST_UID, '', { content: 'Needle personal checklist', created_by: 'user' });
    const projectTodo = await todos.createTask(TEST_UID, pid, { content: 'Completed needle checklist', created_by: 'user' });
    if (!globalTodo.ok || !projectTodo.ok) throw new Error('To-do fixture failed');
    await todos.updateTask(TEST_UID, pid, projectTodo.task.id, { status: 'done' });
    const globalAuto = await autos.createTask(TEST_UID, {
      title: 'Needle daily report', content: 'Prepare report', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    const projectAuto = await autos.createTask(TEST_UID, {
      title: 'Weekly report', content: 'Summarize NEEDLE progress', enabled: false, project_id: pid,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!globalAuto.ok || !projectAuto.ok) throw new Error('Automation fixture failed');
    const otherTodo = await todos.createTask('other-account', '', { content: 'Needle other checklist', created_by: 'user' });
    const otherAuto = await autos.createTask('other-account', {
      title: 'Needle other report', content: 'Other account report', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!otherTodo.ok || !otherAuto.ok) throw new Error('Second-account fixture failed');
    const beforeAutos = await autos.listTasks(TEST_UID);
    const beforeGlobalTodos = await todos.listTasks(TEST_UID, '');
    const beforeProjectTodos = await todos.listTasks(TEST_UID, pid);
    const search = await loadSearch();
    const all = (await search.searchAll(TEST_UID, 'needle')).results;
    expect(all.filter(row => row.kind === 'automation').map(row => row.id).sort())
      .toEqual([globalAuto.task.id, projectAuto.task.id].sort());
    expect(all.filter(row => row.kind === 'todo').map(row => row.id).sort())
      .toEqual([globalTodo.task.id, projectTodo.task.id].sort());
    expect(all.find(row => row.id === projectAuto.task.id)).toMatchObject({ project_id: pid, project_name: 'Launch project' });
    expect(all.find(row => row.id === projectTodo.task.id)).toMatchObject({ project_id: pid, project_name: 'Launch project', status: 'done' });
    for (const kind of ['automation', 'todo'] as const) {
      const filtered = await search.searchAll(TEST_UID, 'needle', { scope: kind });
      expect(filtered.results).toHaveLength(2);
      expect(filtered.results.every(row => row.kind === kind)).toBe(true);
      expect((await search.searchAll('other-account', 'needle', { scope: kind })).results.map(row => row.id))
        .toEqual([kind === 'automation' ? otherAuto.task.id : otherTodo.task.id]);
    }
    // The current Project only narrows Library; the other global-search categories remain account-wide.
    expect((await search.searchAll(TEST_UID, 'needle', { scope: 'todo', projectId: pid })).results).toHaveLength(2);
    expect(await autos.listTasks(TEST_UID)).toEqual(beforeAutos);
    expect(await todos.listTasks(TEST_UID, '')).toEqual(beforeGlobalTodos);
    expect(await todos.listTasks(TEST_UID, pid)).toEqual(beforeProjectTodos);
    await todos.updateTask(TEST_UID, '', globalTodo.task.id, { content: 'Revised checklist' });
    await autos.deleteTask(TEST_UID, projectAuto.task.id);
    expect((await search.searchAll(TEST_UID, 'needle', { scope: 'todo' })).results.map(row => row.id)).toEqual([projectTodo.task.id]);
    expect((await search.searchAll(TEST_UID, 'needle', { scope: 'automation' })).results.map(row => row.id)).toEqual([globalAuto.task.id]);
    expect((await search.searchAll(TEST_UID, 'unmatched phrase', { scope: 'todo' })).results).toEqual([]);
    await autos.updateTask(TEST_UID, globalAuto.task.id, { title: 'Renamed report', content: 'New report body' });
    await todos.deleteTask(TEST_UID, pid, projectTodo.task.id);
    expect((await search.searchAll(TEST_UID, 'needle', { scope: 'automation' })).results).toEqual([]);
    expect((await search.searchAll(TEST_UID, 'needle', { scope: 'todo' })).results).toEqual([]);
    expect((await search.searchAll(TEST_UID, 'Renamed report', { scope: 'automation' })).results)
      .toEqual([expect.objectContaining({ id: globalAuto.task.id, enabled: false })]);
  });

  it('keeps healthy to-dos searchable beside an unreadable local record and restores it', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const todos = await import('../../../../src/main/features/project_tasks');
    const autos = await import('../../../../src/main/features/auto_tasks');
    const { projectTaskFile } = await import('../../../../src/main/paths');
    const project = await projects.createProject(TEST_UID, 'Local project');
    if (!project.ok) throw new Error('Project fixture failed');
    const pid = project.project.project_id;
    const global = await todos.createTask(TEST_UID, '', { content: 'Quarterclose personal checklist', created_by: 'user' });
    const local = await todos.createTask(TEST_UID, pid, { content: 'Quarterclose project checklist', created_by: 'user' });
    const automation = await autos.createTask(TEST_UID, { title: 'Quarterclose automation', content: 'Prepare report',
      enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!global.ok || !local.ok || !automation.ok) throw new Error('Task fixture failed');
    const search = await loadSearch();
    const query = 'quarterclose';
    const snapshot = () => search.searchAll(TEST_UID, query, { scope: 'todo' });
    const ids = [global.task.id, local.task.id].sort();
    expect((await snapshot()).results.map(row => row.id).sort()).toEqual(ids);

    const file = projectTaskFile(TEST_UID, pid, local.task.id);
    const original = fs.readFileSync(file);
    const malformed = '{"version":1,';
    fs.writeFileSync(file, malformed);

    const partial = await snapshot();
    expect(partial.results.map(row => row.id)).toEqual([global.task.id]);
    expect(partial.degradation_code).toBe('todo_scope_unavailable');
    const pages = [];
    for await (const page of search.streamSearch(TEST_UID, query, { scope: 'all', chatSnippetRefs: [] })) pages.push(page);
    expect(pages.at(-1)).toMatchObject({ failed_kinds: ['todo'], pending_kinds: [] });
    expect(pages.at(-1)?.results.filter(row => row.kind === 'todo').map(row => row.id)).toEqual([global.task.id]);
    expect(pages.at(-1)?.results.filter(row => row.kind === 'automation').map(row => row.id)).toEqual([automation.task.id]);
    expect(fs.readFileSync(file, 'utf8')).toBe(malformed);

    fs.writeFileSync(file, original);
    const recovered = await snapshot();
    expect(recovered.results.map(row => row.id).sort()).toEqual(ids);
    expect(recovered.degradation_code).toBeUndefined();
    const recoveredPages = [];
    for await (const page of search.streamSearch(TEST_UID, query, { scope: 'todo' })) recoveredPages.push(page);
    expect(recoveredPages.at(-1)?.failed_kinds).toEqual([]);
    expect(recoveredPages.at(-1)?.results.map(row => row.id).sort()).toEqual(ids);
  });

  it('returns empty for blank query', async () => {
    const provider = libraryProvider();
    const s = await loadSearch(provider);
    const result = await s.searchAll('u1', '');
    expect(result).toEqual({ results: [] });
    expect(provider.embedQuery).not.toHaveBeenCalled();
    expect(provider.searchGlobal).not.toHaveBeenCalled();
    expect(provider.listProjects).not.toHaveBeenCalled();
  });

  it('surfaces a context doc by filename', async () => {
    writeContext('pangolins.md', '# Guide\nThis document discusses pangolins in depth.');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'pangolins');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].kind).toBe('context');
    expect(results[0].path).toBe('pangolins.md');
    expect(results[0].snippet).toBe('pangolins.md');
  });

  it('finds a global Library file by body content when its filename does not match', async () => {
    writeContext('guide.md', '# Guide\npangolins everywhere in the body');
    const s = await loadSearch(libraryProvider({
      globalHits: (userId) => userId === 'u1' ? [{
        rel_path: 'guide.md',
        chunk_idx: 0,
        title: 'Guide',
        content: 'pangolins everywhere in the body',
        score: 0.91,
      }] : [],
    }));
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'pangolins', { scope: 'context' });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      kind: 'context',
      path: 'guide.md',
      title: 'Guide',
      match_source: 'content',
      library_scope: 'global',
    });
    expect(results[0].snippet).toMatch(/pangolins/);
  });

  it('includes the semantic threshold boundary and drops the nearest chunk below it', async () => {
    const s = await loadSearch(libraryProvider({
      globalHits: () => [
        {
          rel_path: 'boundary.md',
          chunk_idx: 0,
          title: 'Boundary',
          content: 'This pangolins result is exactly on the accepted relevance boundary.',
          score: 0.45,
        },
        {
          rel_path: 'unrelated.md',
          chunk_idx: 0,
          title: 'Unrelated',
          content: 'This is merely the nearest vector, not a relevant result.',
          score: 0.449,
        },
      ],
    }));

    const { results } = await s.searchAll('u1', 'pangolins', { scope: 'context' });

    expect(results.map((row) => row.path)).toEqual(['boundary.md']);
  });

  it('searches global plus every project outside a project, then global plus only the active project inside one', async () => {
    const provider = libraryProvider({
      globalHits: () => [{
        rel_path: 'global-source.md',
        chunk_idx: 0,
        content: 'global source contains the nebula marker',
        score: 0.95,
      }],
      projects: [
        { project_id: 'project-a', name: 'Project A' },
        { project_id: 'project-b', name: 'Project B' },
      ],
      projectHits: (_userId, projectId) => [{
        rel_path: `${projectId}-source.md`,
        chunk_idx: 0,
        content: `${projectId} contains the nebula marker`,
        score: projectId === 'project-a' ? 0.8 : 0.9,
      }],
    });
    const s = await loadSearch(provider);

    const global = await s.searchAll('u1', 'nebula marker', {
      scope: 'context',
      limit: 20,
    });
    expect(global.results.map((row) => [
      row.library_scope,
      row.project_id || '',
      row.path,
    ])).toEqual([
      ['global', '', 'global-source.md'],
      ['project', 'project-b', 'project-b-source.md'],
      ['project', 'project-a', 'project-a-source.md'],
    ]);
    expect(provider.searchProject).toHaveBeenCalledTimes(2);

    provider.searchProject.mockClear();
    const scoped = await s.searchAll('u1', 'nebula marker', {
      scope: 'context',
      projectId: 'project-a',
      limit: 20,
    });
    expect(scoped.results.map((row) => [
      row.library_scope,
      row.project_id || '',
      row.path,
    ])).toEqual([
      ['global', '', 'global-source.md'],
      ['project', 'project-a', 'project-a-source.md'],
    ]);
    expect(provider.searchProject).toHaveBeenCalledTimes(1);
    expect(provider.searchProject).toHaveBeenCalledWith(
      'u1',
      'project-a',
      expect.any(Array),
      20,
    );
  });

  it('searches project filenames across all projects and restricts them inside a project', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const first = await projects.createProject(TEST_UID, 'First project');
    const second = await projects.createProject(TEST_UID, 'Second project');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    for (const [projectId, fileName] of [
      [first.project.project_id, 'shared-filename-first.md'],
      [second.project.project_id, 'shared-filename-second.md'],
    ]) {
      const root = path.join(
        tmpDir, TEST_UID, 'cloud', 'projects', projectId, 'contexts',
      );
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, fileName), '# body');
    }
    const s = await loadSearch();

    const global = await s.searchAll(TEST_UID, 'shared-filename', {
      scope: 'context',
      limit: 20,
    });
    expect(global.results.map((row) => row.project_id).sort()).toEqual([
      first.project.project_id,
      second.project.project_id,
    ].sort());

    const scoped = await s.searchAll(TEST_UID, 'shared-filename', {
      scope: 'context',
      projectId: first.project.project_id,
      limit: 20,
    });
    expect(scoped.results.map((row) => row.project_id)).toEqual([
      first.project.project_id,
    ]);
  });

  it('embeds a normalized query once while searching global and multiple project indexes', async () => {
    const provider = libraryProvider({
      projects: [
        { project_id: 'project-a', name: 'Project A' },
        { project_id: 'project-b', name: 'Project B' },
      ],
    });
    const s = await loadSearch(provider);

    await s.searchLibraryContents('u1', '  Nebula Marker  ', { limit: 7 });
    await s.searchLibraryContents('u1', 'nebula marker', { limit: 7 });

    expect(provider.embedQuery).toHaveBeenCalledTimes(1);
    expect(provider.searchGlobal).toHaveBeenCalledTimes(2);
    expect(provider.searchProject).toHaveBeenCalledTimes(4);
    expect(provider.searchProject).toHaveBeenCalledWith(
      'u1',
      'project-a',
      [1, 0, 0],
      7,
    );
  });

  it('bounds merged body results while scanning a large project catalog', async () => {
    const projects = Array.from({ length: 120 }, (_, index) => ({
      project_id: `project-${index}`,
      name: `Project ${index}`,
    }));
    const provider = libraryProvider({
      projects,
      projectHits: (_userId, projectId) => [0, 1].map((chunkIndex) => ({
        rel_path: `${projectId}/scale-${chunkIndex}.md`,
        chunk_idx: 0,
        content: `scale marker content ${projectId} ${chunkIndex}`,
        score: 0.9,
      })),
    });
    const s = await loadSearch(provider);

    const results = await s.searchLibraryContents('u1', 'scale marker', {
      limit: 200,
    });

    expect(results).toHaveLength(200);
    expect(new Set(results.map((row) => `${row.project_id}:${row.path}`)).size).toBe(200);
    expect(provider.embedQuery).toHaveBeenCalledTimes(1);
    expect(provider.searchGlobal).toHaveBeenCalledTimes(1);
    expect(provider.searchProject).toHaveBeenCalledTimes(120);
  });

  it('keeps healthy Library scopes searchable when another vector index fails', async () => {
    const provider = libraryProvider({
      projects: [
        { project_id: 'broken-project', name: 'Broken project' },
        { project_id: 'healthy-project', name: 'Healthy project' },
      ],
    });
    provider.searchGlobal.mockImplementation(() => {
      throw new Error('global vector db unavailable');
    });
    provider.searchProject.mockImplementation((_userId, projectId) => {
      if (projectId === 'broken-project') throw new Error('project vector db unavailable');
      return [{
        rel_path: 'healthy.md',
        chunk_idx: 0,
        content: 'healthy project still contains the marker',
        score: 0.9,
      }];
    });
    const s = await loadSearch(provider);
    const degradations: string[] = [];

    const results = await s.searchLibraryContents('u1', 'marker', {
      limit: 10,
      onDegraded: (code) => degradations.push(code),
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      library_scope: 'project',
      project_id: 'healthy-project',
      path: 'healthy.md',
    });
    expect(new Set(degradations)).toEqual(new Set([
      'library_global_content_unavailable',
      'library_project_content_unavailable',
    ]));
  });

  it('falls back to filename results when query embedding is unavailable', async () => {
    writeContext('embedding-fallback.md', '# body');
    const provider = libraryProvider();
    provider.embedQuery.mockRejectedValue(new Error('embedder unavailable'));
    const s = await loadSearch(provider);
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();

    const searchResult = await s.searchAll('u1', 'embedding-fallback', {
      scope: 'context',
    });

    expect(searchResult.results.map((row) => row.path)).toEqual(['embedding-fallback.md']);
    expect(searchResult.degradation_code).toBe('library_content_embedding_unavailable');
    expect(provider.searchGlobal).not.toHaveBeenCalled();
    expect(provider.listProjects).not.toHaveBeenCalled();
  });

  it('keeps Library body search isolated to the requested user', async () => {
    const s = await loadSearch(libraryProvider({
      globalHits: (userId) => userId === 'u2' ? [{
        rel_path: 'u2-only.md',
        chunk_idx: 0,
        content: 'requested-account-only marker',
        score: 0.9,
      }] : [{
        rel_path: 'u1-only.md',
        chunk_idx: 0,
        content: 'active-account-only marker',
        score: 0.9,
      }],
    }));

    const { results } = await s.searchAll('u2', 'marker', { scope: 'context' });

    expect(results.map((row) => row.path)).toEqual(['u2-only.md']);
  });

  it('deduplicates filename and body hits and keeps an exact filename match', async () => {
    writeContext('nebula-guide.md', '# Guide\nnebula marker');
    const s = await loadSearch(libraryProvider({
      globalHits: () => [{
        rel_path: 'nebula-guide.md',
        chunk_idx: 0,
        content: 'nebula marker in the source body',
        score: 0.92,
      }],
    }));
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();

    const { results } = await s.searchAll('u1', 'nebula-guide.md', {
      scope: 'context',
      limit: 20,
    });

    expect(results.filter((row) => row.path === 'nebula-guide.md')).toHaveLength(1);
    expect(results[0]).toMatchObject({
      path: 'nebula-guide.md',
      snippet: 'nebula-guide.md',
      score: 95,
    });
    expect(results[0].match_source).toBeUndefined();
  });

  it('keeps the best chunk per file without merging identical paths from different projects', async () => {
    const s = await loadSearch(libraryProvider({
      projects: [
        { project_id: 'project-a', name: 'Project A' },
        { project_id: 'project-b', name: 'Project B' },
      ],
      projectHits: (_userId, projectId) => [
        {
          rel_path: 'same-name.md',
          chunk_idx: 0,
          content: `${projectId} weaker chunk`,
          score: 0.6,
        },
        {
          rel_path: 'same-name.md',
          chunk_idx: 1,
          content: `${projectId} best chunk`,
          score: projectId === 'project-a' ? 0.9 : 0.8,
        },
      ],
    }));

    const results = await s.searchLibraryContents('u1', 'best chunk', { limit: 20 });

    expect(results).toHaveLength(2);
    expect(results.map((row) => [row.project_id, row.chunk_idx])).toEqual([
      ['project-a', 1],
      ['project-b', 1],
    ]);
  });

  it('respects scope=chat (no context results)', async () => {
    writeContext('pangolins.md', '# Guide\nunrelated body');
    writeChat('u1', 'c1', [{ role: 'user', content: 'pangolins everywhere', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    await ix.reconcileChatsIndex('u1');
    const { results } = await s.searchAll('u1', 'pangolins', { scope: 'chat' });
    expect(results.every((r) => r.kind === 'chat')).toBe(true);
    expect(results.length).toBeGreaterThan(0);
  });

  it('limits results to the given limit', async () => {
    for (let i = 0; i < 5; i++) writeContext(`keyword-${i}.md`, `# D${i}\nbody`);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const { results } = await s.searchAll('u1', 'keyword', { limit: 2 });
    expect(results.length).toBe(2);
  });

  it('honors a requested single-scope limit above the old 30-row ceiling', async () => {
    for (let i = 0; i < 40; i++) writeContext(`expanded-limit-${i}.md`, `# D${i}\nbody`);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();

    const { results } = await s.searchAll('u1', 'expanded limit', {
      scope: 'context',
      limit: 40,
    });

    expect(results).toHaveLength(40);
  });

  it('reserves space for every result kind in the all-results limit', async () => {
    const s = await loadSearch();
    const rows = [
      ...Array.from({ length: 20 }, (_, index) => ({
        kind: 'context' as const,
        path: `context-${index}.md`,
        snippet: '',
        score: 100 - index,
      })),
      { kind: 'chat' as const, cid: 'chat-1', snippet: '', score: 5 },
      { kind: 'agent' as const, id: 'agent-1', snippet: '', score: 4 },
      { kind: 'skill' as const, id: 'skill-1', snippet: '', score: 3 },
      { kind: 'automation' as const, id: 'auto-1', snippet: '', score: 2 },
      { kind: 'todo' as const, id: 'todo-1', snippet: '', score: 1 },
      { kind: 'connector' as const, id: 'connector-1', snippet: '', score: 1 },
    ];

    const kinds = new Set([
      'context',
      'chat',
      'agent',
      'skill',
      'automation',
      'todo',
      'connector',
    ]);
    // Below, at and above the seven populated kinds: preserve diversity
    // within the cap even when one high-scoring category dominates the input.
    for (const limit of [6, 7, 8]) {
      const limited = s.__searchTestHooks.limitSearchResults(rows, limit, 'all');
      expect(limited).toHaveLength(limit);
      expect(new Set(limited).size).toBe(limit);
      expect(new Set(limited.map(row => row.kind)).size).toBe(Math.min(limit, kinds.size));
      if (limit >= kinds.size) expect(new Set(limited.map(row => row.kind))).toEqual(kinds);
    }
  });

  it('uses the requested user context index even when another user is active', async () => {
    writeContextFor('u1', 'private-u1-marker.md', 'active user data');
    writeContextFor('u2', 'private-u2-marker.md', 'requested user data');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex('u1');
    await ix.reconcileContextsIndex('u2');

    const { results } = await s.searchAll('u2', 'private', { scope: 'context' });

    expect(results.map((result) => result.path)).toEqual(['private-u2-marker.md']);
  });
});

describe('search › searchContexts', () => {
  it.each(['postings', 'document'] as const)(
    'recovers a malformed %s snapshot even when source size and time are unchanged', async corruption => {
      writeContext('needle.md', 'The user source remains authoritative and unchanged.');
      const paths = await import('../../../../src/main/paths');
      const storage = await import('../../../../src/main/features/search/storage');
      const source = path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'needle.md');
      const bytes = fs.readFileSync(source);
      const stat = fs.statSync(source);
      const snapshot = paths.userContextsIndexPath(TEST_UID);
      fs.mkdirSync(path.dirname(snapshot), { recursive: true });
      fs.writeFileSync(snapshot, JSON.stringify({
        version: storage.SCHEMA_VERSION, kind: 'context',
        files: { 'needle.md': { mtime: stat.mtimeMs, size: stat.size } },
        docs: { 'needle.md': corruption === 'document' ? null : {
          kind: 'context', fileKey: 'needle.md', path: 'needle.md', title: 'needle.md', len: 9,
          _tokens: ['needle'],
        } },
        postings: { needle: corruption === 'postings' ? 'invalid' : [['needle.md', 1]] },
      }));
      const search = await loadSearch();
      await expect(search.searchContexts('needle', TEST_UID)).resolves.toEqual([
        expect.objectContaining({ kind: 'context', path: 'needle.md', title: 'needle.md' }),
      ]);
      expect(fs.readFileSync(source)).toEqual(bytes);
      expect(fs.statSync(source).mtimeMs).toBe(stat.mtimeMs);
      await (await import('../../../../src/main/features/search/indexer')).flushAll();
      expect((await storage.loadIndex(snapshot, 'context')).postings.needle)
        .toEqual([['needle.md', 1]]);
    },
  );

  it('returns empty when no contexts indexed', async () => {
    const s = await loadSearch();
    const r = await s.searchContexts('anything');
    expect(r).toEqual([]);
  });

  it('ranks a direct filename match (body no longer matters)', async () => {
    writeContext('rhubarb.md', '# Tight\nunrelated body');
    writeContext('noisy.md', '# Noisy\n' + 'lorem '.repeat(500) + 'rhubarb ' + 'ipsum '.repeat(500));
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('rhubarb');
    // Only the file whose name contains "rhubarb" should surface.
    expect(results.length).toBe(1);
    expect(results[0].path).toBe('rhubarb.md');
  });

  it('matches on directory segment', async () => {
    writeContext('notes/2024/meeting.md', 'body');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('notes');
    expect(results[0].path).toBe('notes/2024/meeting.md');
  });

  it('reuses the reconciled context snapshot across query keystrokes', async () => {
    writeContext('stable-name.md', 'body');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    fs.rmSync(path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'stable-name.md'));

    expect((await s.searchContexts('stable')).length).toBe(1);
    ix.invalidateContextsIndex(TEST_UID);
    expect(await s.searchContexts('stable')).toEqual([]);
  });
});

describe('search › searchChats — group-chat shape end-to-end', () => {
  it.each(['constructor', '__proto__'])(
    'indexes and searches a new message containing %s after restarting with a saved index',
    async (term) => {
      const messages = [{ from: 'user', text: 'baseline message', ts: 't1' }];
      writeChat(TEST_UID, 'restart-chat', messages);
      const oldIndexer = await import('../../../../src/main/features/search/indexer');
      await oldIndexer.reconcileChatsIndex(TEST_UID);
      await oldIndexer.flushAll();
      vi.resetModules();

      const message = { from: 'user', text: `${term} freshmarker`, ts: 't2' };
      writeChat(TEST_UID, 'restart-chat', [...messages, message]);
      const ix = await import('../../../../src/main/features/search/indexer');
      await ix.indexChatMessage(TEST_UID, 'restart-chat', 1, message);
      const s = await loadSearch();
      expect(await s.searchChats(TEST_UID, 'freshmarker')).toMatchObject([
        { cid: 'restart-chat', msg_index: 1, snippet: message.text },
      ]);
      expect(await s.searchChats(TEST_UID, term)).toHaveLength(1);
      expect(await s.searchChats(TEST_UID, term === 'constructor' ? '__proto__' : 'constructor')).toEqual([]);
      await ix.dropChatConversation(TEST_UID, 'restart-chat');
      // Remove the source too so reconciliation cannot re-add it.
      fs.unlinkSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'restart-chat.jsonl'));
      expect(await s.searchChats(TEST_UID, term)).toEqual([]);
    },
  );

  it('rebuilds a v4 index with incomplete postings even when source metadata is unchanged', async () => {
    const message = { from: 'user', text: 'constructor recoveredmarker', ts: 't1' };
    writeChat(TEST_UID, 'partial-chat', [message]);
    const paths = await import('../../../../src/main/paths');
    const idxPath = paths.userChatsIndexPath(TEST_UID);
    const source = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'partial-chat.jsonl');
    const stat = fs.statSync(source);
    fs.mkdirSync(path.dirname(idxPath), { recursive: true });
    // A failed append can leave the doc present without its posting rows;
    // later successful appends can make the file metadata look up to date.
    fs.writeFileSync(idxPath, JSON.stringify({
      version: 4, kind: 'chat',
      files: { 'partial-chat': { mtime: stat.mtimeMs, size: stat.size } },
      docs: { 'chat:partial-chat:0': {
        kind: 'chat', fileKey: 'partial-chat', cid: 'partial-chat', msg_index: 0,
        len: message.text.length, _tokens: ['constructor', 'recoveredmarker'],
      } },
      postings: {},
    }));
    const s = await loadSearch();
    // The legacy snapshot is still migrating: this is a first build.
    expect(await s.searchChatsWithStatus(TEST_UID, 'recoveredmarker')).toEqual({ results: [], indexComplete: false, indexBuilding: true });
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);
    await s.reconcileActive();
    expect(await s.searchChats(TEST_UID, 'recoveredmarker')).toMatchObject([
      { cid: 'partial-chat', msg_index: 0, snippet: message.text },
    ]);
    expect(fs.readFileSync(source, 'utf8')).toBe(JSON.stringify(message) + '\n');
  });

  it('finds a query token in current group-chat jsonl shape and returns a snippet', async () => {
    // Pin the bug-fix path: bus refactor changed `<cid>.jsonl` from
    // `{role, content, time}` to `{id, ts, from, to, mentions, text}`.
    // `searchChats` must (a) read text via `text` field for snippet, and
    // (b) `searchAll` with scope=chat must surface the result.
    writeChat('u1', 'cgroup', [
      { id: 'm0', ts: '2026-01-01T00:00:00Z', from: 'user', to: ['commander'], mentions: [], text: 'discussing pangolin habitat' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'pangolin');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].cid).toBe('cgroup');
    expect(results[0].msg_id).toBe('m0');
    expect(results[0].role).toBe('user');
    // Snippet must include the matched token (proves `text` field is being
    // read, not the absent `content`).
    expect(results[0].snippet).toMatch(/pangolin/);
  });
});

describe('search › searchChats', () => {
  it('excludes app-owned background history from both real search and rebuild without deleting its source',async()=>{
    const chats=await import('../../../../src/main/features/chats');const hidden=await chats.createConversation(TEST_UID,{kind:'app_task',title:'Background media'}),visible=await chats.createConversation(TEST_UID,{title:'My media task'});
    for(const row of [hidden,visible])writeChat(TEST_UID,row.conversation_id,[{role:'user',content:'unique media archive reference',time:'2026-11-12T00:00:00Z'}]);
    const ix=await import('../../../../src/main/features/search/indexer');await ix.reconcileChatsIndex(TEST_UID);const search=await loadSearch();
    expect((await search.searchChats(TEST_UID,'unique media archive reference')).map(r=>r.cid)).toEqual([visible.conversation_id]);
    expect(fs.existsSync(path.join(tmpDir,TEST_UID,'cloud/chats',hidden.conversation_id+'.jsonl'))).toBe(true);expect((await chats.getConversationMetadata(TEST_UID,hidden.conversation_id))?.kind).toBe('app_task');
  });

  it('filters old app-task postings from previews, snippets and progressive results before repairing only derived data', async () => {
    const boot = await import('../../../../src/main/util/boot_init');
    boot.configureBootAdmission({ isRuntimeBusy: () => true });
    try {
      const chats = await import('../../../../src/main/features/chats');
      const store = await import('../../../../src/main/features/search/chat_store');
      const hidden = await chats.createConversation(TEST_UID, { kind: 'app_task', title: 'Internal archive' });
      const visible = await chats.createConversation(TEST_UID, { title: 'App notes' });
      const text = 'archivevisibilitymarker';
      for (const row of [hidden, visible]) {
        writeChat(TEST_UID, row.conversation_id, [{ role: 'user', content: text, time: 't' }]);
        store.replaceConversation(TEST_UID, row.conversation_id,
          [{ cid: row.conversation_id, msgIndex: 0, role: 'user', time: 't', text }],
          { mtime: 1, size: 1, next: 1 });
      }
      const source = path.join(tmpDir, TEST_UID, 'cloud/chats', `${hidden.conversation_id}.jsonl`);
      const before = fs.readFileSync(source);
      const search = await loadSearch();
      for (const includeChatSnippets of [false, true]) {
        expect((await search.searchAll(TEST_UID, text, { scope: 'chat', includeChatSnippets })).results.map(row => row.cid))
          .toEqual([visible.conversation_id]);
      }
      const pages = [];
      for await (const page of search.streamSearch(TEST_UID, text, { scope: 'chat' })) pages.push(page);
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) expect(page.results.map(row => row.cid)).toEqual([visible.conversation_id]);
      const ix = await import('../../../../src/main/features/search/indexer');
      expect((await ix.reconcileChatsIndex(TEST_UID)).complete).toBe(true);
      expect(store.indexedConversationIds(TEST_UID)).toEqual(new Set([visible.conversation_id]));
      expect(fs.readFileSync(source)).toEqual(before);
      expect((await chats.getConversationMetadata(TEST_UID, hidden.conversation_id))?.kind).toBe('app_task');
    } finally { boot._resetForTests(); }
  });

  it('fills conv_title from _index.json when present', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'widget question', time: 't' }]);
    const indexFile = path.join(tmpDir, 'u1', 'cloud', 'chats', '_index.json');
    fs.writeFileSync(indexFile, JSON.stringify([
      { conversation_id: 'c1', title: 'About widgets' },
    ]));
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'widget');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].conv_title).toBe('About widgets');
  });

  it('falls back to default title when _index.json is missing', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'thingamajig', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', 'thingamajig');
    expect(results[0].conv_title).toBe('New conversation');
  });

  it('serves a usable invalidated snapshot and schedules one idle repair', async () => {
    writeChat(TEST_UID, 'c1', [{ role: 'user', content: 'stale snapshot token', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const compactIndex = path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json');
    fs.writeFileSync(compactIndex, JSON.stringify([
      { conversation_id: 'c1', title: 'Synced title' },
    ]));
    ix.invalidateChatsIndex(TEST_UID);

    const page = await s.searchChatsWithStatus(TEST_UID, 'snapshot token');
    expect(page.indexComplete).toBe(false);
    expect(page.results.some((result) => result.cid === 'c1')).toBe(true);
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);

    await s.searchChats(TEST_UID, 'snapshot token');
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);
    s.__searchTestHooks.cancelChatRepair(TEST_UID);
    await ix.reconcileChatsIndex(TEST_UID);
    expect((await s.searchChatsWithStatus(TEST_UID, 'snapshot token')).indexComplete).toBe(true);
  });

  it.each([false, true])('excludes deleted postings before the quota and permits restored or uncatalogued history (preview=%s)', async (preview) => {
    writeChat(TEST_UID, 'removed', [{ role: 'user', content: 'ecommerce domain', time: 't' }]);
    writeChat(TEST_UID, 'retained', [{ role: 'user', content: 'ecommerce', time: 't' }]);
    const catalogFile = path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json');
    const rows = [{ conversation_id: 'removed', title: 'Removed task', created_at: '2020-01-01T00:00:00Z' }];
    fs.writeFileSync(catalogFile, JSON.stringify(rows));
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    const store = await import('../../../../src/main/features/search/chat_store');
    const chats = await import('../../../../src/main/features/chats');
    await ix.reconcileChatsIndex(TEST_UID);
    // Prime the compact catalog, then perform the actual tombstone/file deletion.
    expect((await s.searchChats(TEST_UID, 'ecommerce domain', { limit: 1 }))[0].cid).toBe('removed');
    await chats.deleteConversation(TEST_UID, 'removed');
    expect(JSON.parse(fs.readFileSync(catalogFile, 'utf8'))[0].deleted_at).toBeTruthy();
    // A busy repair may still expose committed postings; a delayed sync payload
    // can also recreate the file. Neither derived state overrides the tombstone.
    writeChat(TEST_UID, 'removed', [{ role: 'user', content: 'ecommerce domain', time: 't' }]);
    const st = fs.statSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'removed.jsonl'));
    store.replaceConversation(TEST_UID, 'removed', [{ cid: 'removed', msgIndex: 0,
      role: 'user', time: 't', text: 'ecommerce domain' }], { mtime: st.mtimeMs, size: st.size, next: 1 });
    expect(store.postingsFor(TEST_UID, 'domain')).toHaveLength(1);
    for (const scope of ['chat', 'all'] as const) {
      const result = await s.searchAll(TEST_UID, 'ecommerce domain', {
        scope, limit: 1, includeLibraryContent: false, includeChatSnippets: !preview,
      });
      expect(result.results.map(row => row.cid)).toEqual(['retained']);
    }
    // A later authoritative restore must become visible even when the earlier
    // deletion was cached. Uncatalogued, valid legacy history remains searchable.
    fs.writeFileSync(catalogFile, JSON.stringify(rows));
    chats.invalidateConversationCaches(TEST_UID);
    expect((await s.searchChats(TEST_UID, 'domain', { includeSnippets: !preview })).map(row => row.cid))
      .toEqual(['removed']);
  });

  it.each([false, true])('omits missing source files even while their postings remain (preview=%s)', async (preview) => {
    writeChat(TEST_UID, 'missing', [{ role: 'user', content: 'missing orphan', time: 't' }]);
    writeChat(TEST_UID, 'valid', [{ role: 'user', content: 'orphan', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    fs.unlinkSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'missing.jsonl'));
    const result = await s.searchChatsWithStatus(TEST_UID, 'missing orphan', { limit: 1, includeSnippets: !preview });
    expect(result.results.map(row => row.cid)).toEqual(['valid']);
    expect(result.indexComplete).toBe(false);
  });

  it.each([false, true])('rejects legacy global files owned by an unavailable project, then permits project recovery (preview=%s)', async preview => {
    const projectDir = path.join(tmpDir, TEST_UID, 'cloud', 'projects', 'old-project');
    fs.mkdirSync(path.join(projectDir, 'chats'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'chats', '_index.json'), JSON.stringify([
      { conversation_id: 'old-project-chat', title: 'Project history', project_id: 'old-project', kind: 'normal' },
    ]));
    // Exact legacy shape from the reported May 23 records: project index remains,
    // project.json is absent, and transcript still lives in the old global root.
    writeChat(TEST_UID, 'old-project-chat', [{ role: 'user', content: '电商领域', time: '2026-05-23T12:26:00' }]);
    writeChat(TEST_UID, 'legacy-global', [{ role: 'user', content: '电商领域', time: 't' }]);
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const store = await import('../../../../src/main/features/search/chat_store');
    for (const cid of ['old-project-chat', 'legacy-global']) {
      store.replaceConversation(TEST_UID, cid, [{ cid, msgIndex: 0, role: 'user', time: '', text: '电商领域' }],
        { mtime: 1, size: 1, next: 1 });
    }
    const s = await loadSearch();
    expect((await s.searchChats(TEST_UID, '电商领域', { includeSnippets: !preview })).map(row => row.cid))
      .toEqual(['legacy-global']);
    fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify({ project_id: 'old-project', name: 'Recovered project' }));
    (await import('../../../../src/main/features/chats')).invalidateConversationCaches(TEST_UID);
    const recovered = await s.searchChats(TEST_UID, '电商领域', { includeSnippets: !preview });
    expect(recovered.find(row => row.cid === 'old-project-chat')).toMatchObject({
      conv_title: 'Project history', project_id: 'old-project', project_name: 'Recovered project',
    });
  });

  it('keeps a current global conversation searchable despite an old unavailable project location', async () => {
    writeChat(TEST_UID, 'moved', [{ role: 'user', content: 'movedhistory', time: 't' }]);
    fs.writeFileSync(path.join(tmpDir, TEST_UID, 'cloud', 'chats', '_index.json'), JSON.stringify([
      { conversation_id: 'moved', title: 'Current global task', kind: 'normal', _sync_rev: 2 },
    ]));
    const oldRoot = path.join(tmpDir, TEST_UID, 'cloud', 'projects', 'old-project', 'chats');
    fs.mkdirSync(oldRoot, { recursive: true });
    fs.writeFileSync(path.join(oldRoot, '_index.json'), JSON.stringify([
      { conversation_id: 'moved', project_id: 'old-project', title: 'Old location', _sync_rev: 1 },
    ]));
    const s = await loadSearch();
    await (await import('../../../../src/main/features/search/indexer')).reconcileChatsIndex(TEST_UID);
    const hits = await s.searchChats(TEST_UID, 'movedhistory');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ cid: 'moved', conv_title: 'Current global task' });
    expect(hits[0]).not.toHaveProperty('project_id');
  });

  it.each([false, true])('recovers from an unreadable orphan ownership catalog (preview=%s)', async preview => {
    writeChat(TEST_UID, 'healthy', [{ role: 'user', content: 'catalogrecovery', time: 't' }]);
    writeChat(TEST_UID, 'legacy', [{ role: 'user', content: 'catalogrecovery', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const broken = path.join(tmpDir, TEST_UID, 'cloud', 'projects', 'missing-project', 'chats');
    fs.mkdirSync(broken, { recursive: true });
    const index = path.join(broken, '_index.json');
    const legacyTranscript = path.join(tmpDir, TEST_UID, 'cloud', 'chats', 'legacy.jsonl');
    const original = fs.readFileSync(legacyTranscript);
    fs.writeFileSync(index, '{');
    (await import('../../../../src/main/features/conversation_deletions')).invalidateTaskDeletions(TEST_UID);
    s.invalidateChatDisplayCatalog(TEST_UID);
    const search = () => s.searchChatsWithStatus(TEST_UID, 'catalogrecovery', { includeSnippets: !preview });
    const page = await search();
    expect(page.results.map(row => row.cid)).toContain('healthy');
    expect(page.indexComplete).toBe(false);
    expect(searchDiagnosticLog.warn).toHaveBeenCalledWith('chat ownership catalog unavailable; coverage incomplete');

    fs.writeFileSync(index, JSON.stringify([{ conversation_id: 'legacy', project_id: 'missing-project', kind: 'normal' }]));
    const recovered = await search();
    expect(recovered.results.map(row => row.cid)).toEqual(['healthy']);
    expect(recovered.indexComplete).toBe(true);
    expect(fs.readFileSync(legacyTranscript)).toEqual(original);
  });

  it.each([false, true])('handles snippet failure without reviving a source removed during the read (remove=%s)', async (remove) => {
    writeChat(TEST_UID, 'c1', [{ role: 'user', content: 'recoverysource', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const snippets = await import('../../../../src/main/features/search/chat-snippets');
    const spy = vi.spyOn(snippets, 'readChatSnippets').mockImplementationOnce(async file => {
      if (remove) fs.unlinkSync(file);
      throw new Error('controlled snippet boundary failure');
    });
    try {
      const result = await s.searchChatsWithStatus(TEST_UID, 'recoverysource');
      expect(result.indexComplete).toBe(false);
      expect(result.results.map(row => row.cid)).toEqual(remove ? [] : ['c1']);
      if (!remove) expect(result.results[0].snippet).toBe('');
    } finally { spy.mockRestore(); }
    writeChat(TEST_UID, 'c1', [{ role: 'user', content: 'recoverysource', time: 't' }]);
    await ix.reconcileChatsIndex(TEST_UID);
    expect((await s.searchChats(TEST_UID, 'recoverysource'))[0].snippet).toContain('recoverysource');
  });

  it('revalidates chat deletions after a slower Library result finishes', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const removed = await chats.createConversation(TEST_UID, { title: 'Removed during Library search' });
    const cid = removed.conversation_id;
    writeChat(TEST_UID, cid, [{ role: 'user', content: 'libraryrace', time: 't' }]);
    writeChat(TEST_UID, 'retained', [{ role: 'user', content: 'libraryrace', time: 't' }]);
    let release!: () => void, chatFinished!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const chatReady = new Promise<void>(resolve => { chatFinished = resolve; });
    const provider = libraryProvider();
    provider.embedQuery.mockImplementation(async () => { await gate; return [1, 0, 0]; });
    const s = await loadSearch(provider);
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const snippets = await import('../../../../src/main/features/search/chat-snippets');
    const read = snippets.readChatSnippets;
    let reads = 0;
    const spy = vi.spyOn(snippets, 'readChatSnippets').mockImplementation(async (...args) => {
      const rows = await read(...args);
      // Both source reads have finished; allow the chat bucket's final cached
      // catalog check and promise continuation to settle before deleting it.
      if (++reads === 2) setImmediate(chatFinished);
      return rows;
    });
    const pending = s.searchAll(TEST_UID, 'libraryrace');
    try {
      await chatReady;
      expect(provider.embedQuery).toHaveBeenCalledOnce();
      expect(await chats.deleteConversation(TEST_UID, cid)).toBe(true);
      release();
      expect((await pending).results.filter(row => row.kind === 'chat').map(row => row.cid)).toEqual(['retained']);
    } finally { release(); await pending; spy.mockRestore(); }
  });

  it('rejects an in-flight snippet reply captured before the conversation was deleted', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const removed = await chats.createConversation(TEST_UID, { title: 'Removed while enriching' });
    const cid = removed.conversation_id;
    writeChat(TEST_UID, cid, [{ role: 'user', content: 'enrichmentrace', time: 't' }]);
    writeChat(TEST_UID, 'retained', [{ role: 'user', content: 'enrichmentrace', time: 't' }]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);
    const snippets = await import('../../../../src/main/features/search/chat-snippets');
    const read = snippets.readChatSnippets;
    let captured!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { captured = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(snippets, 'readChatSnippets').mockImplementation(async (...args) => {
      const rows = await read(...args);
      if (args[0].endsWith(`${cid}.jsonl`)) { captured(); await gate; }
      return rows;
    });
    const pending = s.searchChats(TEST_UID, 'enrichmentrace');
    try {
      await started;
      expect(await chats.deleteConversation(TEST_UID, cid)).toBe(true);
      release();
      expect((await pending).map(row => row.cid)).toEqual(['retained']);
    } finally { release(); await pending; spy.mockRestore(); }
  });

  it('caches display metadata and invalidates it on conversation/project rename', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const chats = await import('../../../../src/main/features/chats');
    const createdProject = await projects.createProject(TEST_UID, 'Original project');
    expect(createdProject.ok).toBe(true);
    if (!createdProject.ok) return;
    const projectId = createdProject.project.project_id;
    const conversation = await chats.createConversation(TEST_UID, {
      title: 'Original conversation',
      projectId,
    });
    const jsonl = path.join(
      tmpDir, TEST_UID, 'cloud', 'projects', projectId, 'chats',
      `${conversation.conversation_id}.jsonl`,
    );
    fs.writeFileSync(jsonl, `${JSON.stringify({
      role: 'user', content: 'display catalog keyword', time: 't',
    })}\n`);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex(TEST_UID);

    let results = await s.searchChats(TEST_UID, 'catalog keyword');
    expect(results[0]).toMatchObject({
      conv_title: 'Original conversation',
      project_name: 'Original project',
    });

    await chats.renameConversation(
      TEST_UID, conversation.conversation_id, 'Renamed conversation', projectId);
    await projects.renameProject(TEST_UID, projectId, 'Renamed project');
    results = await s.searchChats(TEST_UID, 'catalog keyword');
    expect(results[0]).toMatchObject({
      conv_title: 'Renamed conversation',
      project_name: 'Renamed project',
    });

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      await s.searchChats(TEST_UID, 'catalog keyword');
      const metadataReads = readSpy.mock.calls.filter(([file]) => (
        String(file).endsWith('_index.json') || String(file).endsWith('project.json')
      ));
      expect(metadataReads).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }
  });
});

describe('search › context snippet', () => {
  it('uses the relPath as snippet (body is not read)', async () => {
    writeContext('deep/sub/distinctivemarker.md', 'body has a different word');
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileContextsIndex();
    const results = await s.searchContexts('distinctivemarker');
    expect(results[0].snippet).toBe('deep/sub/distinctivemarker.md');
  });
});

describe('search › CJK bigram anchor (noise-doc rejection)', () => {
  // The bug shape that motivated the anchor filter: a user searches
  // `苏格拉底` (a 4-char term whose individual chars `苏`/`格`/`拉`/`底`
  // appear all over the corpus). Without anchoring, BM25 accumulates
  // unigram contributions for every doc that contains any of those chars
  // — and the noise docs flood the result list while the actual term
  // appears nowhere. With anchoring, the result list is empty whenever
  // no doc contains an adjacent-pair anchor (`苏格` / `格拉` / `拉底`).
  it('rejects docs that contain only individual CJK chars from a multi-char query', async () => {
    // None of these chats contains the full bigram `苏格` / `格拉` / `拉底`,
    // but every one contains at least one of `拉` / `底` (very common chars).
    writeChat('u1', 'noise1', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '把这些候选拉成清单' },
    ]);
    writeChat('u1', 'noise2', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '底层日志已经写好了' },
    ]);
    writeChat('u1', 'noise3', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '关于学习教育的整理' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '苏格拉底');
    expect(results).toEqual([]);
  });

  it('keeps a doc that contains an adjacent-pair anchor from the query', async () => {
    writeChat('u1', 'hit', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '苏格拉底的对话风格' },
    ]);
    writeChat('u1', 'noise', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '把候选拉到底层' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '苏格拉底');
    expect(results.length).toBe(1);
    expect(results[0].cid).toBe('hit');
  });

  it('single-char CJK query still works (no bigram in tokens → no anchor filter)', async () => {
    writeChat('u1', 'c1', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], mentions: [], text: '今天聊水的处理' },
    ]);
    const s = await loadSearch();
    const ix = await import('../../../../src/main/features/search/indexer');
    await ix.reconcileChatsIndex('u1');
    const results = await s.searchChats('u1', '水');
    expect(results.length).toBe(1);
    expect(results[0].cid).toBe('c1');
  });
});

// Typing two words means "find where I wrote about both". A plain OR sum lets
// one word repeated in an otherwise unrelated message outrank the message that
// actually contains the whole query, so the answer never reaches the screen —
// the reported symptom for a two-word product-name search.
describe('search › multi-term coverage', () => {
  // The shape that actually loses: the answer is one long message that says
  // each word once, while short messages repeat a single word. BM25 rewards
  // the repetition and penalises the length, so relevance alone ranks the
  // real answer below every partial match.
  function writeCoverageCorpus(): void {
    writeChat(TEST_UID, 'both-terms', [{
      from: 'user',
      ts: '2026-01-01T00:00:00Z',
      text: `draft post about minimax h3 ${'and the rest of a long working note '.repeat(20)}`,
    }]);
    for (let i = 0; i < 8; i++) {
      writeChat(TEST_UID, `single-${i}`, [{
        from: 'user', ts: '2026-01-02T00:00:00Z', text: 'minimax '.repeat(12).trim(),
      }]);
    }
    for (let i = 0; i < 20; i++) {
      writeChat(TEST_UID, `filler-${i}`, [{
        from: 'user', ts: '2026-01-03T00:00:00Z', text: `unrelated conversation number ${i}`,
      }]);
    }
  }

  it('ranks the message carrying every query term above higher-scoring partial matches', async () => {
    writeCoverageCorpus();
    await (await import('../../../../src/main/features/search/indexer')).reconcileChatsIndex(TEST_UID);
    const s = await loadSearch();
    const results = await s.searchChats(TEST_UID, 'minimax h3');

    expect(results[0]?.cid).toBe('both-terms');
    // Independent check that the tier is doing the work: on raw relevance
    // alone a partial match still wins, so ordering by score would bury it.
    const partial = results.find((row) => row.cid !== 'both-terms');
    expect(partial).toBeDefined();
    expect(partial!.score).toBeGreaterThan(results[0].score);
  });

  it('keeps the full-query match inside a merge limit that partial matches would fill', async () => {
    writeCoverageCorpus();
    await (await import('../../../../src/main/features/search/indexer')).reconcileChatsIndex(TEST_UID);
    const s = await loadSearch();
    // limit 4 → one reserved chat slot; the rest fills by raw score, which
    // every partial match wins.
    const { results } = await s.searchAll(TEST_UID, 'minimax h3', { limit: 4 });

    expect(results).toHaveLength(4);
    expect(results.some((row) => row.cid === 'both-terms')).toBe(true);
  });

  it('does not let a repeated query word inflate coverage', async () => {
    writeCoverageCorpus();
    await (await import('../../../../src/main/features/search/indexer')).reconcileChatsIndex(TEST_UID);
    const s = await loadSearch();
    // "minimax minimax" covers one distinct term, exactly like "minimax":
    // the partial matches must not be promoted into the full-coverage tier.
    const results = await s.searchChats(TEST_UID, 'minimax minimax');

    expect(results[0]?.cid).not.toBe('both-terms');
  });
});

describe('search › reconcileAll', () => {
  it('runs without throwing on an empty workspace', async () => {
    const s = await loadSearch();
    await expect(s.reconcileAll()).resolves.toBeUndefined();
  });

  it('skips reserved top-level dirs instead of creating fake per-user indexes', async () => {
    // Create one real user dir with chats, plus some reserved dirs
    writeChat('real_user', 'c1', [{ role: 'user', content: 'target', time: 't' }]);
    const reserved = ['users', 'logs', 'shared', 'search', 'openclaw', 'venv'];
    for (const name of reserved) {
      // A sentinel user-shaped subtree makes the assertion prove that the
      // top-level directory was skipped, rather than merely observing that
      // an empty scan happened not to publish an index.
      writeChat(name, 'must-not-index', [{ role: 'user', content: 'reserved sentinel', time: 't' }]);
    }

    const s = await loadSearch();
    await s.reconcileAll();

    const paths = await import('../../../../src/main/paths');
    const store = await import('../../../../src/main/features/search/chat_store');
    expect([...store.readAllWatermarks('real_user').keys()]).toContain('c1');
    for (const name of reserved) {
      expect([...store.readAllWatermarks(name).keys()], name).not.toContain('must-not-index');
      expect(fs.existsSync(paths.userContextsIndexPath(name)), name).toBe(false);
      expect(fs.existsSync(paths.userChatsIndexPath(name)), name).toBe(false);
    }
  });
});

describe('search › startup reconcile', () => {
  it('reuses a current-schema snapshot and defers validation until the first query', async () => {
    writeChat(TEST_UID, 'active-chat', [
      { role: 'user', content: 'startup fallback token', time: 't' },
    ]);
    writeChat('inactive-user', 'inactive-chat', [
      { role: 'user', content: 'should not be scanned at startup', time: 't' },
    ]);
    const chatStore = await import('../../../../src/main/features/search/chat_store');
    // An index this build understands and that was completed at least once,
    // but which no longer covers the conversation. Startup must reuse it
    // rather than walk history; query time stays the repair boundary.
    chatStore.writeSourceStamp(TEST_UID, 'stale-but-readable');
    expect(chatStore.docCount(TEST_UID)).toBe(0);

    const s = await loadSearch();
    await s.reconcileActive();

    const indexer = await import('../../../../src/main/features/search/indexer');
    expect(chatStore.docCount(TEST_UID), 'startup reused instead of scanning').toBe(0);
    expect(indexer.isChatsIndexTrusted(TEST_UID)).toBe(false);
    expect(fs.existsSync(chatStore.chatStorePath('inactive-user')),
      'an inactive profile must not be scanned at startup').toBe(false);
    // Built once before, so only catch-up is pending: not announced as building.
    expect(await s.searchChatsWithStatus(TEST_UID, 'fallback token')).toEqual({ results: [], indexComplete: false, indexBuilding: false });
    expect(s.__searchTestHooks.hasPendingChatRepair(TEST_UID)).toBe(true);
    await indexer.reconcileChatsIndex(TEST_UID);
    const results = await s.searchChats(TEST_UID, 'fallback token');
    expect(results.some((result) => result.cid === 'active-chat')).toBe(true);
  });

  // A snapshot this build cannot read is discarded by `loadIndex`, so the
  // whole history has to be re-tokenized. Leaving that to the first query
  // makes the user's first search after an upgrade wait for a full rebuild,
  // and the startup cohort is the cheap place to absorb it.
  it('rebuilds an index that was never completed, and ignores the retired snapshot', async () => {
    // The old startup gate read `chats.idx.json` to decide whether an index
    // could be reused. That file still sits in every existing profile and now
    // says nothing about the store, so a leftover snapshot must not be able to
    // suppress the rebuild — chat search would come back empty with no error.
    writeChat(TEST_UID, 'active-chat', [
      { role: 'user', content: 'startup fallback token', time: 't' },
    ]);
    writeChat('inactive-user', 'inactive-chat', [
      { role: 'user', content: 'should not be scanned at startup', time: 't' },
    ]);
    const paths = await import('../../../../src/main/paths');
    const legacySnapshot = paths.userChatsIndexPath(TEST_UID);
    fs.mkdirSync(path.dirname(legacySnapshot), { recursive: true });
    fs.writeFileSync(legacySnapshot, JSON.stringify({
      version: 4, kind: 'chat', files: { 'active-chat': { mtime: 0, size: 0, next: 1 } },
      docs: {}, postings: {},
    }));

    const s = await loadSearch();
    await s.reconcileActive();

    const indexer = await import('../../../../src/main/features/search/indexer');
    const chatStore = await import('../../../../src/main/features/search/chat_store');
    expect(indexer.isChatsIndexTrusted(TEST_UID)).toBe(true);
    expect(chatStore.docCount(TEST_UID), 'the conversation was indexed for real').toBe(1);
    expect(fs.existsSync(chatStore.chatStorePath('inactive-user'))).toBe(false);
  });

  it('migrates off the retired chat snapshot and reclaims its disk', async () => {
    // The snapshot is not ported into the store: it was stale on a real
    // profile (two thirds of conversations) and carried hundreds of thousands
    // of single-document terms. The rebuild from the JSONL source is the
    // migration; this leaves nothing behind to grow again.
    writeChat(TEST_UID, 'active-chat', [
      { role: 'user', content: 'migration marker quokka', time: 't' },
    ]);
    const paths = await import('../../../../src/main/paths');
    const snapshot = paths.userChatsIndexPath(TEST_UID);
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    fs.writeFileSync(snapshot, JSON.stringify({ version: 4, kind: 'chat', files: {}, docs: {}, postings: {} }));
    fs.writeFileSync(`${snapshot}.tmp`, 'half-written flush');

    const chatStore = await import('../../../../src/main/features/search/chat_store');
    // Seed real free pages: calling a method is not evidence of disk reclamation.
    const { default: Database } = await import('better-sqlite3');
    chatStore.docCount(TEST_UID);
    const db = new Database(chatStore.chatStorePath(TEST_UID));
    const s = await loadSearch();
    try {
      db.exec('CREATE TABLE reclaim_fixture (body BLOB); INSERT INTO reclaim_fixture VALUES (zeroblob(40000000)); DROP TABLE reclaim_fixture');
      expect((db.pragma('freelist_count', { simple: true }) as number)
        * (db.pragma('page_size', { simple: true }) as number)).toBeGreaterThan(32 * 1024 * 1024);
      await s.reconcileActive();
      expect(db.pragma('freelist_count', { simple: true })).toBe(0);
    } finally { db.close(); }
    expect(fs.existsSync(snapshot), 'the retired snapshot is removed').toBe(false);
    expect(fs.existsSync(`${snapshot}.tmp`), 'and so is a half-written flush').toBe(false);
    const results = await s.searchChats(TEST_UID, 'quokka');
    expect(results.some((r) => r.cid === 'active-chat'),
      'history stays searchable through the store').toBe(true);
  });

  it('bounds chat source stats instead of awaiting every JSONL serially', async () => {
    for (let i = 0; i < 96; i++) {
      writeChat(TEST_UID, `chat-${i}`, [{ role: 'user', content: `message ${i}`, time: 't' }]);
    }
    const indexer = await import('../../../../src/main/features/search/indexer');
    let active = 0;
    let maxActive = 0;
    const files = await indexer.__searchIndexerTestHooks.listUserChats(TEST_UID, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return { mtimeMs: 1, size: 1 };
    });

    expect(files).toHaveLength(96);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(indexer.__searchIndexerTestHooks.chatStatConcurrency);
  });
});

describe('search › re-exports from indexer', () => {
  it('re-exports the mutator hooks so callers can use one module', async () => {
    const s = await loadSearch();
    expect(typeof s.upsertContext).toBe('function');
    expect(typeof s.dropContext).toBe('function');
    expect(typeof s.indexChatMessage).toBe('function');
    expect(typeof s.dropChatConversation).toBe('function');
    expect(typeof s.flushAll).toBe('function');
    // skill / agent chat-message indexers were removed alongside the
    // skill_chats / agent_chats search scopes (see `_unlinkLegacyIndexes`).
    // Don't add assertions for them back — those scopes are intentionally
    // out of search.
  });
});


async function publishedSearchDiagnostics(calls: unknown[][]): Promise<string> {
  // Exercise the actual final logger redactor too: boundary tests must not
  // report a leak that the real logger already removes.
  const logger = await vi.importActual<typeof import('../../../../src/main/logger')>('../../../../src/main/logger');
  return JSON.stringify(logger.redact(calls));
}
function privateReadFailure(): Error {
  try { fs.readFileSync(path.join(tmpDir, "owner's-PRIVATE_SEARCH_DETAIL.txt")); }
  catch (error) { return error as Error; }
  throw new Error('Expected the private fixture file to be absent');
}


describe('search diagnostic privacy', () => {
  it('keeps the active account out of successful startup diagnostics after central redaction', async () => {
    const uid = 'private_search_account_identifier';
    (await import('../../../../src/main/features/users')).activateUser(uid);
    const search = await loadSearch(); await search.reconcileActive();
    const records = searchDiagnosticLog.info.mock.calls.filter(call => String(call[0]).startsWith('reconcileActive done'));
    expect(records).toHaveLength(1);
    expect(await publishedSearchDiagnostics(records)).not.toContain(uid);
  });

  it('keeps the active account out of failed startup diagnostics and preserves recovery', async () => {
    const uid = 'private_search_account_identifier';
    (await import('../../../../src/main/features/users')).activateUser(uid);
    const search = await loadSearch(); const indexer = await import('../../../../src/main/features/search/indexer');
    const repair = vi.spyOn(indexer, 'reconcileContextsIndex').mockRejectedValueOnce(privateReadFailure());
    try {
      await expect(search.reconcileActive()).resolves.toBeUndefined();
      const records = searchDiagnosticLog.warn.mock.calls.filter(call => String(call[0]).startsWith('reconcile user'));
      expect(records).toHaveLength(1);
      expect(await publishedSearchDiagnostics(records)).not.toContain(uid);
    } finally { repair.mockRestore(); }
    await search.reconcileActive();
  });

  it('reports a project search failure without account, project or raw filesystem details', async () => {
    const uid = 'private_search_account_identifier', pid = 'private_project_identifier';
    const search = await loadSearch(); const files = await import('../../../../src/main/features/project_files');
    const failure = vi.spyOn(files, 'listProjectFiles').mockRejectedValueOnce(privateReadFailure());
    try {
      await expect(search.searchProjectContexts(uid, pid, 'query')).resolves.toEqual([]);
      const records = searchDiagnosticLog.warn.mock.calls.filter(call => String(call[0]).startsWith('project contexts search failed'));
      expect(records).toHaveLength(1);
      const published = await publishedSearchDiagnostics(records);
      for (const value of [uid, pid, 'PRIVATE_SEARCH_DETAIL']) expect(published).not.toContain(value);
    } finally { failure.mockRestore(); }
  });

  it('keeps a real legacy-index unlink failure private even when its source root contains an apostrophe', async () => {
    const privateRoot = path.join(tmpDir, "owner's-PRIVATE_SEARCH_DETAIL");
    fs.mkdirSync(privateRoot); process.env.ORKAS_WORKSPACE_ROOT = privateRoot; vi.resetModules();
    (await import('../../../../src/main/features/users')).activateUser(TEST_UID);
    const paths = await import('../../../../src/main/paths');
    const legacy = path.join(paths.userSearchDir(TEST_UID), 'skill_chats.idx.json');
    fs.mkdirSync(legacy, { recursive: true });
    const search = await loadSearch(); await search.reconcileActive();
    const records = searchDiagnosticLog.warn.mock.calls.filter(call => String(call[0]).startsWith('legacy idx unlink'));
    expect(records).toHaveLength(1);
    expect(await publishedSearchDiagnostics(records)).not.toContain('PRIVATE_SEARCH_DETAIL');
    expect(fs.statSync(legacy).isDirectory()).toBe(true);
    fs.rmdirSync(legacy); await search.reconcileActive();
    expect(searchDiagnosticLog.warn.mock.calls.filter(call => String(call[0]).startsWith('legacy idx unlink'))).toHaveLength(1);
  });
});
