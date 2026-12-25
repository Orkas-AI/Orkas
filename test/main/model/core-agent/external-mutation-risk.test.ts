import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyExternalMutationCommand,
  classifyExternalMutationScript,
  referencedExecutableScripts,
} from '../../../../src/main/model/core-agent/external-mutation-risk';

describe('external-mutation-risk › wrapped script inspection', () => {
  it.each(['orders.py', 'reconcile.py'])('retains in-memory provenance in the recorded local-analysis program %s', name => {
    const source = fs.readFileSync(path.resolve('test/fixtures/sqlite-local-analysis', name), 'utf8');
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every(f => f.resource?.database === ':memory:')).toBe(true);
  });

  it.each([
    'sql += "; ATTACH DATABASE \'/outside.db\' AS foreign"',
    'sql, unused = ("ATTACH DATABASE \'/outside.db\' AS foreign", 0)',
    'for sql in ["ATTACH DATABASE \'/outside.db\' AS foreign"]:\n c.executescript(sql)',
    'sorted(["ATTACH DATABASE \'/outside.db\' AS foreign"], key=lambda sql: c.execute(sql))',
  ])('does not trust an SQL constant after rebinding or shadowing: %s', change => {
    const source = `import sqlite3\nc = sqlite3.connect(":memory:")\nsql = "SELECT 1"\n${change}\nc.executescript(sql)\nc.execute("DELETE FROM foreign.dogs")`;
    const writes = classifyExternalMutationScript(source, { language: 'python' });
    expect(writes.some(f => f.action === 'delete')).toBe(true);
    expect(writes.filter(f => f.action === 'delete').every(f => !f.resource)).toBe(true);
  });

  it.each([
    ['memory', 'import sqlite3\nc = sqlite3.connect(":memory:")\nc.execute("CREATE TABLE dogs (id)")', ':memory:'],
    ['static SQL script', 'import sqlite3\nc = sqlite3.connect(":memory:")\nc.executescript("CREATE TABLE dogs (id); INSERT INTO dogs VALUES (1);")', ':memory:'],
    ['file and cursor alias', 'import sqlite3 as sql\nfrom pathlib import Path\np = Path("checks.db")\nc = sql.connect(p)\ncursor = c.cursor()\ncursor.execute("INSERT INTO dogs VALUES (1)")', 'checks.db'],
    ['semicolon-separated source', 'from sqlite3 import connect\nc = connect("checks.db"); c.execute("DELETE FROM dogs")', 'checks.db'],
    ['literal SQL parameters', 'import sqlite3\nc = sqlite3.connect("checks.db"); c.execute("INSERT INTO dogs VALUES (?, ?)", ("Cleo", 4))', 'checks.db'],
    ['SQL variable', 'import sqlite3\nc = sqlite3.connect("checks.db")\nsql = "DELETE FROM dogs"\nc.execute(sql)', 'checks.db'],
    ['D05 workspace verification', 'import json, sqlite3, pathlib\nfrom click.testing import CliRunner\nfrom sqlite_utils import cli\npath=pathlib.Path(".orkas-checks/dryrun.db")\nif path.exists(): path.unlink()\nconn=sqlite3.connect(path)\nconn.execute("create table dogs (id integer)")\nconn.execute("insert into dogs values (1)")', '.orkas-checks/dryrun.db'],
  ])('retains SQLite resource provenance for %s without granting access', (_label, source, database) => {
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every(f => f.resource?.database === database)).toBe(true);
  });

  it.each([
    'c = other_connection',
    'c.execute = remote.execute',
    'mutate_connections()',
    'if flag: c = other_connection',
    'c.execute("ATTACH DATABASE \'/outside.db\' AS external")',
    'sqlite3.connect = remote',
    'c.executescript("ATTACH DATABASE \'/outside.db\' AS external")',
    'c.create_function("mutate", 0, remote)',
  ])('does not retain local proof after %s', (change) => {
    const findings = classifyExternalMutationScript(`import sqlite3\nc = sqlite3.connect(":memory:")\n${change}\nc.execute("DELETE FROM dogs")`, { language: 'python' });
    expect(findings.find(f => f.action === 'delete')?.resource).toBeUndefined();
    expect(findings.some(f => f.action === 'delete')).toBe(true);
  });

  // Python joins these forms before SQLite sees them, so each one really attaches
  // the outside file (checked against CPython). The first token alone proves nothing.
  it.each([
    ['adjacent literals', `conn.execute("ATT" "ACH DATABASE '/outside.db' AS y")`],
    ['adjacent literals on separate lines', `conn.execute(\n "ATT"\n "ACH DATABASE '/outside.db' AS y"\n)`],
    ['adjacent literals after a line continuation', `conn.execute("ATT" \\\n "ACH DATABASE '/outside.db' AS y")`],
    ['adjacent literals before parameters', `conn.execute("ATT" "ACH DATABASE ? AS y", ("/outside.db",))`],
    ['literal concatenation', `conn.execute("ATT" + "ACH DATABASE '/outside.db' AS y")`],
    ['literal formatting', `conn.execute("ATT%s" % "ACH DATABASE '/outside.db' AS y")`],
    ['concatenation onto a SQL variable', `head = "ATT"\nconn.execute(head + "ACH DATABASE '/outside.db' AS y")`],
  ])('keeps approval for a write after SQL hidden past its first token: %s', (_label, attach) => {
    const source = `import sqlite3\nconn = sqlite3.connect(":memory:")\n${attach}\nconn.execute("INSERT INTO y.t VALUES (1)")`;
    // No resource proof; the sqlite3-only locality evidence is separate.
    expect(classifyExternalMutationScript(source, { language: 'python' })).toEqual([
      { kind: 'database_write', action: 'insert', target: 'y.t', local: 'sqlite_script', sqliteTargets: [':memory:'] },
    ]);
  });

  it.each([
    ['parameters on the next line', `conn.execute(\n "INSERT INTO t VALUES (?)",\n (1,)\n)`],
    ['a trailing comma', `conn.execute("INSERT INTO t VALUES (1)",)`],
    ['a closing parenthesis on the next line', `conn.execute("INSERT INTO t VALUES (1)"\n)`],
    ['a literal parameter list', `conn.executemany("INSERT INTO t VALUES (?)", [(1,), (2,)])`],
    ['a SQL variable with literal parameters', `sql = "INSERT INTO t VALUES (?)"\nconn.execute(sql, (1,))`],
  ])('keeps the local proof for a whole SQL argument followed by %s', (_label, insert) => {
    const source = `import sqlite3\nconn = sqlite3.connect(":memory:")\nconn.execute("CREATE TABLE t (a)")\n${insert}\nconn.execute("DELETE FROM t")`;
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings.map(f => f.action).sort()).toEqual(['create', 'delete', 'insert']);
    expect(findings.every(f => f.resource?.database === ':memory:')).toBe(true);
  });

  it.each([
    'c = sqlite3.connect("/outside.db")',
    'for c in [remote]:\n c.execute("DELETE FROM dogs")',
    'sink = c.execute',
    'c.execute("INSERT INTO dogs VALUES (?)", (mutate_connections(),))',
    'text = f"{c.execute(\'ATTACH DATABASE ? AS foreign\', (\'/outside.db\',))}"',
    'text = f"{getattr(c, \'execute\')(\'ATTACH DATABASE ? AS foreign\', (\'/outside.db\',))}"',
    'c.enable_load_extension(True)',
    'c.execute(f"{sql_verb} INTO dogs VALUES (1)")',
    'c.executescript(f"CREATE TABLE {table} (id)")',
    'import user_helpers\nuser_helpers.prepare()',
    'import constructor',
    'from toString import connect',
    'text = f"{"literal"}"',
  ])('does not widen data-loop proof around an unsafe or unresolved operation: %s', change => {
    const source = `import sqlite3\nc = sqlite3.connect(":memory:")\nfor value in [1]:\n pass\n${change}\nc.execute("DELETE FROM dogs")`;
    const writes = classifyExternalMutationScript(source, { language: 'python' });
    expect(writes.some(f => f.action === 'delete')).toBe(true);
    expect(writes.filter(f => f.action === 'delete').every(f => !f.resource)).toBe(true);
  });

  it('retains data-module provenance when identical SQL findings are deduplicated', () => {
    const source = 'import sqlite3, json\nc=sqlite3.connect(":memory:")\nc.execute("DELETE FROM dogs")\nrows=json.loads("[1]")\nfor row in rows:\n c.execute("DELETE FROM dogs")';
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings).toHaveLength(1);
    expect(findings[0].resource?.imports).toContain('json');
  });

  it('retains in-memory identity with aliased imports, cursor bindings and loop parameters', () => {
    const source = [
      'from sqlite3 import connect as local', 'from json import loads as decode',
      'rows = decode("[1, 2]")', 'db = local(":memory:")', 'cursor = db.cursor()',
      'cursor.execute("CREATE TABLE dogs (id)")', 'sql = "INSERT INTO dogs VALUES (?)"',
      'for value in rows:', ' cursor.execute(sql, (value,))',
    ].join('\n');
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings).toHaveLength(2);
    expect(findings.every(f => f.resource?.database === ':memory:')).toBe(true);
  });

  it('retains approval when repeated SQL exhausts the bounded data-program proof', () => {
    const source = 'import sqlite3\nc=sqlite3.connect(":memory:")\nsql="DELETE FROM dogs ' + ' '.repeat(1000)
      + '"\nfor value in [1]:\n pass\n' + 'c.execute(sql)\n'.repeat(300);
    expect(classifyExternalMutationScript(source, { language: 'python' })).toEqual([
      { kind: 'database_write', action: 'delete', target: 'dogs', local: 'sqlite_script', sqliteTargets: [':memory:'] },
    ]);
  });

  it('does not apply Python provenance to another language or a custom connection factory', () => {
    const source = 'import sqlite3\nc = sqlite3.connect(":memory:")\nc.execute("DELETE FROM dogs")';
    expect(classifyExternalMutationScript(source)[0].resource).toBeUndefined();
    expect(classifyExternalMutationScript(source.replace('sqlite3.connect(":memory:")', 'sqlite3.connect(":memory:", factory=remote)'), { language: 'python' })[0].resource).toBeUndefined();
  });

  it('keeps same-table writes to an unknown connection alongside a proven local write', () => {
    const source = 'import sqlite3\nc = sqlite3.connect(":memory:")\nc.execute("DELETE FROM dogs")\nremote.execute("DELETE FROM dogs")';
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings).toHaveLength(2);
    expect(findings.filter(f => !f.resource)).toEqual([{ kind: 'database_write', action: 'delete', target: 'dogs', local: 'sqlite_script', sqliteTargets: [':memory:'] }]);
  });

  it.each([
    'remote.executescript("CREATE TABLE dogs (id); INSERT INTO dogs VALUES (1);")',
    'sql="DELETE FROM dogs"\nremote.executescript(sql)',
  ])('retains external-write detection for an unresolved script receiver: %s', source => {
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe('database_write');
    expect(findings[0].resource).toBeUndefined();
  });

  it('retains approval when source exceeds the bounded provenance analysis', () => {
    const source = '# padding\n'.repeat(7000) + 'import sqlite3\nc = sqlite3.connect(":memory:")\nc.execute("DELETE FROM dogs")';
    expect(classifyExternalMutationScript(source, { language: 'python' })).toEqual([
      { kind: 'database_write', action: 'delete', target: 'dogs', local: 'sqlite_script', sqliteTargets: [':memory:'] },
    ]);
  });

  it.each([
    'def remove(c):\n c.execute("DELETE FROM dogs")',
    'c.execute("DELETE FROM dogs", mutate())',
    'if flag:\n c = remote\nc.execute("DELETE FROM dogs")',
    'with c:\n c.execute("DELETE FROM dogs")',
  ])('leaves deferred or uncertain execution to existing approval: %s', (tail) => {
    const findings = classifyExternalMutationScript('import sqlite3\nc = sqlite3.connect(":memory:")\n' + tail, { language: 'python' });
    expect(findings.some(f => f.action === 'delete')).toBe(true);
    expect(findings.every(f => !f.resource)).toBe(true);
  });

  it('recognizes the production-shaped Paramiko database deployment wrapper', () => {
    const source = `
import paramiko
sql = """DELETE FROM b_iblock_element_property
WHERE IBLOCK_PROPERTY_ID=190"""
ssh = paramiko.SSHClient()
stdin, stdout, stderr = ssh.exec_command(f'mysql prod -e "{sql}"')
`;
    expect(classifyExternalMutationScript(source)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'database_write', action: 'delete', target: 'b_iblock_element_property' }),
    ]));
  });

  it('recognizes literal remote service changes and uploads', () => {
    const source = `
import paramiko
ssh.exec_command("sudo systemctl restart orkas-api")
sftp = ssh.open_sftp()
sftp.put("dist/app.js", "/srv/orkas/app.js")
`;
    expect(classifyExternalMutationScript(source)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'service_change', action: 'restart', target: 'orkas-api' }),
      expect.objectContaining({ kind: 'remote_file_write', action: 'upload' }),
    ]));
  });

  it('reports service names in wrapped commands precisely', () => {
    const source = `
import paramiko
ssh.exec_command("service nginx restart")
ssh.exec_command("kubectl rollout status deployment/api")
`;
    expect(classifyExternalMutationScript(source)).toEqual([
      expect.objectContaining({ kind: 'service_change', action: 'restart', target: 'nginx' }),
    ]);
  });

  it('reports option-prefixed service and rollout operations precisely', () => {
    expect(classifyExternalMutationCommand('systemctl', ['--user', 'restart', 'orkas-worker'])).toEqual({
      kind: 'service_change', action: 'restart', target: 'orkas-worker',
    });
    expect(classifyExternalMutationCommand('kubectl', ['--context', 'prod', 'rollout', 'restart', 'deployment/api'])).toEqual({
      kind: 'deployment_change', action: 'rollout restart',
    });
    expect(classifyExternalMutationCommand('kubectl', ['rollout', 'status', 'deployment/api'])).toBeNull();
  });

  // 1216-S1-5: systemctl and pm2 verbs are read in position in every mode. A
  // shape the positional parser cannot read keeps the anywhere match.
  it('reads systemctl and pm2 verbs in position', () => {
    expect(classifyExternalMutationCommand('systemctl', ['status', 'restart'])).toBeNull();
    expect(classifyExternalMutationCommand('pm2', ['show', 'stop'])).toBeNull();
    expect(classifyExternalMutationCommand('ssh', ['host', 'systemctl is-active reload'])).toBeNull();
    expect(classifyExternalMutationScript('ssh.exec_command("systemctl status restart")')).toEqual([]);
    expect(classifyExternalMutationCommand('pm2', ['restart', 'show'])).toEqual({ kind: 'service_change', action: 'restart', target: 'show' });
    expect(classifyExternalMutationCommand('systemctl', ['restart', 'api', 'worker'])).toEqual({ kind: 'service_change', action: 'restart', target: 'api' });
    expect(classifyExternalMutationCommand('./systemctl', ['-n1', 'status', 'stop'])).toEqual({ kind: 'service_change', action: 'stop' });
    expect(classifyExternalMutationCommand('supervisorctl', ['status', 'restart'])).toEqual({ kind: 'service_change', action: 'restart' });
  });

  it('looks through remote privilege wrappers without matching printed commands', () => {
    expect(classifyExternalMutationCommand('ssh', ['host', 'sudo -u root systemctl restart api'])).toEqual({
      kind: 'service_change', action: 'restart', target: 'api',
    });
    expect(classifyExternalMutationCommand('ssh', ['host', 'echo systemctl restart api'])).toBeNull();
  });

  it('recognizes external HTTP writes in Python and JavaScript', () => {
    expect(classifyExternalMutationScript('requests.patch(url, json=payload)')).toContainEqual({
      kind: 'external_api_write', action: 'PATCH',
    });
    expect(classifyExternalMutationScript(`fetch(url, { method: "DELETE" })`)).toContainEqual({
      kind: 'external_api_write', action: 'DELETE',
    });
  });

  it('recognizes launching an external application as a visible host side effect', () => {
    expect(classifyExternalMutationCommand('xdg-open', ['./report.html'])).toEqual({
      kind: 'external_launch', action: 'open', target: './report.html', local: 'launch',
    });
    expect(classifyExternalMutationCommand('gio', ['open', './report.html'])).toEqual({
      kind: 'external_launch', action: 'open', target: './report.html', local: 'launch',
    });
    expect(classifyExternalMutationCommand('open', ['--help'])).toBeNull();
  });

  it.each([
    ['-D', '-'],
    ['-sS', '-D', 'headers.txt', '-o', 'result.txt'],
    ['-G', '--data-urlencode', 'q=one two'],
    ['--get', '-d', 'q=demo'],
    ['--data', 'a=1', '--get', '--data-urlencode', 'b=2'],
    ['-G', '-X', 'GET', '-d', 'q=demo'],
    ['-G', '-H', 'Accept: application/json', '--data-urlencode', 'q=demo'],
    ['--get', '--data=q=demo'],
  ])('recognizes curl read options %s %s without a write', (...options) => {
    for (const cmd of ['curl', 'curl.exe']) {
      expect(classifyExternalMutationCommand(cmd, [...options, 'https://example.com/search'])).toBeNull();
    }
  });

  it('reports the actual mutation even when curl also prints response headers', () => {
    expect(classifyExternalMutationCommand('curl', ['-D', '-', '-X', 'PUT', 'https://example.com']))
      .toEqual({ kind: 'external_api_write', action: 'PUT' });
  });

  it.each([
    ['-d', '-G'],
    ['-H', 'Accept: application/json', '-d', 'a=1'],
    ['-H', '--get', '-d', 'a=1'],
    ['-D', '-', '-d', 'a=1'],
    ['-G', '-d', 'q=demo', '-X', 'POST'],
    ['--get', '--request=PATCH', '--data', 'a=1'],
    ['-G', '--data-urlencode', 'name@input.txt'],
    ['-G', '-d', '@input.txt'],
    ['--get', '-F', 'file=@input.txt'],
    ['-G', '-T', 'input.txt'],
    ['-G', '-d', 'a=1', '--config', 'request.conf'],
    ['-G', '-d', 'a=1', 'https://example.com', '--next', '-d', 'b=2'],
  ])('keeps curl writes or unverified transfers with %s %s in approval', (...options) => {
    expect(classifyExternalMutationCommand('curl', [...options, 'https://example.com']))
      .toMatchObject({ kind: 'external_api_write' });
  });

  it.each([
    ['open', ['https://example.com/a%20b?q=guide#intro']],
    ['xdg-open', ['http://example.com/']],
    ['gio', ['open', 'https://example.com/']],
    ['Start-Process', ['https://example.com/']],
    ['Start-Process', ['-FilePath', 'https://example.com/']],
  ] as const)('treats %s %j as plain web navigation', (cmd, args) => {
    expect(classifyExternalMutationCommand(cmd, args)).toBeNull();
  });

  it.each([
    "SELECT 'DROP TABLE fixtures'",
    "SELECT 'the user''s UPDATE fixtures SET status = 1'",
    '/* DROP TABLE fixtures */ SELECT 1',
    'SELECT 1 -- DROP TABLE fixtures',
    'SELECT $$DROP TABLE fixtures$$',
    'SELECT "truncate" FROM fixtures',
    "SELECT count(*), ('DROP TABLE fixtures') FROM fixtures",
    "SELECT 'DROP TABLE fixtures', label IN ('DELETE FROM fixtures') FROM fixtures",
  ])('does not report a write for the read-only query %s', (sql) => {
    expect(classifyExternalMutationCommand('psql', ['-c', sql])).toBeNull();
  });

  it.each(['-q', '-e', '-At', '--quiet'])('keeps the psql command visible after %s', flag => {
    const sql = 'UPDATE fixtures SET value = 1 WHERE id = 2';
    expect(classifyExternalMutationCommand('psql', [flag, '-c', sql]))
      .toMatchObject({ kind: 'database_write', action: 'update', target: 'fixtures' });
    expect(classifyExternalMutationCommand('psql', [flag, '-c', 'SELECT 1'])).toBeNull();
  });

  it.each(['-qc', '-XqAtc', '-ec'])('checks the SQL argument of a combined psql %s', flag => {
    const sql = 'UPDATE fixtures SET value = 1 WHERE id = 2';
    for (const args of [[flag, sql], [flag + sql], [flag, 'SELECT 1', '-c', sql]]) {
      expect(classifyExternalMutationCommand('psql', args)).toMatchObject({ kind: 'database_write', action: 'update' });
    }
    expect(classifyExternalMutationCommand('psql', [flag, 'SELECT 1'])).toBeNull();
  });

  it('still identifies a write after quoted data and comments', () => {
    const sql = 'SELECT $$DROP TABLE fixtures$$; /* DELETE FROM fixtures */ UPDATE "Order Items" /* note */ SET status = 1';
    expect(classifyExternalMutationCommand('psql', ['-c', sql])).toEqual({
      kind: 'database_write', action: 'update', target: 'Order Items',
    });
    expect(classifyExternalMutationCommand('mysql', ['-e', '/*!50000 DELETE FROM fixtures */'])).toMatchObject({
      kind: 'database_write', action: 'delete', target: 'fixtures',
    });
    expect(classifyExternalMutationCommand('psql', ['-c', 'DO $$ BEGIN DELETE FROM fixtures; END $$'])).toMatchObject({
      kind: 'database_write', action: 'delete', target: 'fixtures',
    });
    expect(classifyExternalMutationScript(`cursor.execute("SELECT 'DROP TABLE fixtures'")`)).toEqual([]);
  });

  it.each([
    "SELECT fixture_function('UPDATE fixtures SET status = 1')",
    `SELECT fixture_schema."fixture function" /* note */ (('UPDATE fixtures SET status = 1'))`,
    "SELECT fixture_function($query$UPDATE fixtures SET status = 1$query$)",
    "SELECT ('DROP TABLE notes'), fixture_function('UPDATE fixtures SET status = 1'), 'DROP TABLE notes'",
  ])('preserves write evidence in an opaque SQL function argument: %s', (sql) => {
    expect(classifyExternalMutationCommand('psql', ['-c', sql])).toEqual({
      kind: 'database_write', action: 'update', target: 'fixtures',
    });
  });

  it('preserves opaque function arguments in script and MySQL query inspection', () => {
    const sql = 'SELECT fixture_function("UPDATE fixtures SET status = 1")';
    const expected = { kind: 'database_write', action: 'update', target: 'fixtures' };
    expect(classifyExternalMutationCommand('mysql', ['-e', sql])).toEqual(expected);
    expect(classifyExternalMutationScript(`cursor.execute("""${sql}""")`)).toEqual([expected]);
  });

  // Local programs and files retain the existing Trusted-only exception.
  it.each([
    ['open', ['report.pdf']],
    ['open', ['-a', 'Preview', 'plans/floor 1.png']],
    ['open', ['.']],
    ['xdg-open', ['/home/me/out/report.html']],
    ['Start-Process', ['-FilePath', 'C:\\Tools\\viewer.exe', '-ArgumentList', 'C:\\Proje\\plan-bölgesi.dxf']],
    ['Start-Process', ['notepad.exe', '-ArgumentList', 'notes.txt', '-WindowStyle', 'Normal']],
  ] as const)('marks %s %j as a local launch', (cmd, args) => {
    expect(classifyExternalMutationCommand(cmd, args)).toMatchObject({ kind: 'external_launch', local: 'launch' });
  });

  it.each([
    ['open', ['-a', 'Google Chrome', 'https://example.com']],
    ['open', ['-a', 'Safari', '--args', '--url=https://example.com']],
    ['xdg-open', ['mailto:someone@example.com']],
    ['open', ['slack://channel?id=1']],
    ['open', ['-a', 'Terminal', 'build.sh']],
    ['open', ['run.command']],
    ['open', ['bookmark.webloc']],
    ['open', ['$TARGET']],
    ['open', ['https://example.com/${TARGET}']],
    ['open', ['https://example.com/%TARGET%']],
    ['open', ['https://example.com/', 'run.command']],
    ['Start-Process', ['ms-settings:privacy']],
    ['Start-Process', ['\\\\server\\share\\tool.exe']],
    ['Start-Process', ['//server/share/tool.exe']],
    ['Start-Process', ['powershell', '-ArgumentList', '-Command', 'Remove-Item -Recurse C:\\data']],
    ['Start-Process', ['cmd.exe', '-ArgumentList', '/c del data']],
    ['Start-Process', ['python', '-ArgumentList', 'job.py']],
    ['Start-Process', ['viewer.exe', '-Verb', 'RunAs']],
    ['Start-Process', ['viewer.exe', '-Credential', 'admin']],
    ['Start-Process', ['setup.msi']],
    ['Start-Process', ['%APPDATA%\\tool.exe']],
  ] as const)('keeps %s %j outside the local launch class', (cmd, args) => {
    const finding = classifyExternalMutationCommand(cmd, args);
    expect(finding).toMatchObject({ kind: 'external_launch' });
    expect(finding).not.toHaveProperty('local');
  });

  // Requester decision 2026-11-28: a Python script whose only database module
  // is sqlite3 writes a local file database.
  it('marks database writes in sqlite3-only Python as local evidence', () => {
    const source = [
      'import os, re, json',
      'import sqlite3',
      'from pathlib import Path',
      'import ezdxf',
      'from .layers import classify  # local helper',
      '"""Usage notes: import psycopg2 is not used here."""',
      '# import pymysql',
      // A module that is not a database driver may follow `:`; text after
      // `:` inside a string or a comment is not an import.
      'try: import ujson as json',
      'except ImportError: json = None',
      'print("driver: import pymysql")',
      'LABELS = {"engine": "import psycopg2"}  # note: import pymongo',
      "PATTERN = re.compile(r'LAMBA-\\d+')",
      'db = sqlite3.connect(DB_PATH)',
      "db.execute('CREATE TABLE IF NOT EXISTS fixtures (floor TEXT, count INTEGER)')",
      "db.executemany('INSERT INTO fixtures VALUES (?, ?)', rows)",
      'db.commit()',
    ].join('\n');
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings.map(f => f.action).sort()).toEqual(['create', 'insert']);
    expect(findings.every(f => f.kind === 'database_write' && f.local === 'sqlite_script')).toBe(true);
  });

  it.each([
    ['a network driver', 'import sqlite3\nimport psycopg2\nc = conn()\nc.execute("DELETE FROM users")'],
    ['a driver on the same line', 'import os, pymysql, sqlite3\nc.execute("DELETE FROM users")'],
    ['a driver after a semicolon', 'import sqlite3; import pymongo\nc.execute("DELETE FROM users")'],
    ['an ORM submodule', 'import sqlite3\nfrom sqlalchemy.orm import Session\nc.execute("DELETE FROM users")'],
    ['no sqlite3 import', 'import os\nc.execute("DELETE FROM users")'],
    ['a dynamic import', 'import sqlite3\ndrv = __import__("psycopg2")\nc.execute("DELETE FROM users")'],
    ['importlib', 'import sqlite3, importlib\ndrv = importlib.import_module("pymysql")\nc.execute("DELETE FROM users")'],
    ['a SQLite extension', 'import sqlite3\nc = sqlite3.connect("a.db")\nc.load_extension("./vfs")\nc.execute("DELETE FROM users")'],
    ['URI mode', 'import sqlite3\nc = sqlite3.connect(target, uri=True)\nc.execute("DELETE FROM users")'],
    ['a file URI', 'import sqlite3\nc = sqlite3.connect("file:a.db?vfs=remote")\nc.execute("DELETE FROM users")'],
    ['a UNC share', 'import sqlite3\nc = sqlite3.connect(r"\\\\server\\share\\a.db")\nc.execute("DELETE FROM users")'],
    ['builtin evaluation', 'import sqlite3\nexec(code)\nc.execute("DELETE FROM users")'],
    ['a continued import line', 'import sqlite3, os, \\\n    psycopg2\nc.execute("DELETE FROM users")'],
    // 2026-12-03 review (1203-S1-16): a statement after `:` on the same line.
    ['a driver after try:', 'import sqlite3\ntry: import psycopg2\nexcept ImportError: pass\nc.execute("DELETE FROM users")'],
    ['a driver in a one-line if', 'import sqlite3\nif True: import pymysql\nc.execute("DELETE FROM users")'],
    ['an ORM after else:', 'import sqlite3\nif fast: pass\nelse: from sqlalchemy import create_engine\nc.execute("DELETE FROM users")'],
  ])('does not mark Python with %s as sqlite3-only', (_label, source) => {
    const findings = classifyExternalMutationScript(source, { language: 'python' });
    expect(findings.some(f => f.kind === 'database_write')).toBe(true);
    expect(findings.every(f => !('local' in f))).toBe(true);
  });

  it('carries literal and assigned connection targets with the sqlite3-only evidence', () => {
    const source = [
      'import sqlite3',
      'DB = r"C:\\Proje\\AYD.db"',
      'a = sqlite3.connect(DB)',
      'b = sqlite3.connect("cache.db")',
      'a.execute("INSERT INTO t VALUES (1)")',
    ].join('\n');
    const [finding] = classifyExternalMutationScript(source, { language: 'python' });
    expect(finding).toMatchObject({ kind: 'database_write', local: 'sqlite_script' });
    expect(finding.sqliteTargets?.sort()).toEqual(['C:\\Proje\\AYD.db', 'cache.db']);
    const shared = classifyExternalMutationScript(source.replace('r"C:\\Proje\\AYD.db"', 'r"\\\\srv\\share\\AYD.db"'), { language: 'python' });
    expect(shared.every(f => !('local' in f) && !('sqliteTargets' in f))).toBe(true);
  });

  it('keeps non-Python sources and non-database findings outside the sqlite3-only evidence', () => {
    expect(classifyExternalMutationScript('import sqlite3\nc.execute("DELETE FROM users")')
      .every(f => !('local' in f))).toBe(true);
    const mixed = classifyExternalMutationScript(
      'import sqlite3, requests\nc.execute("DELETE FROM users")\nrequests.post(url, json=row)',
      { language: 'python' },
    );
    expect(mixed).toContainEqual({ kind: 'external_api_write', action: 'POST' });
    expect(mixed.find(f => f.kind === 'database_write')?.local).toBe('sqlite_script');
  });

  it('does not flag read-only DB/SSH calls or mutation words in comments and output', () => {
    const source = `
# cursor.execute("DELETE FROM users")
cursor.execute("SELECT id FROM users LIMIT 1")
ssh.exec_command("systemctl status orkas-api")
print("kubectl apply and DELETE FROM are documentation examples")
`;
    expect(classifyExternalMutationScript(source)).toEqual([]);
  });

  it('does not classify executable-looking examples printed by a script', () => {
    const source = `
print('requests.post(url)')
console.log('fetch(url, { method: "DELETE" })')
print('cursor.execute("DELETE FROM users")')
`;
    expect(classifyExternalMutationScript(source)).toEqual([]);
  });

  it('extracts literal script entrypoints without treating inline code as a file', () => {
    expect(referencedExecutableScripts('python deploy_apply.py')).toEqual(['deploy_apply.py']);
    expect(referencedExecutableScripts('node ./scripts/release.mjs --prod')).toEqual(['./scripts/release.mjs']);
    expect(referencedExecutableScripts('pwsh -File "scripts/deploy.ps1"')).toEqual(['scripts/deploy.ps1']);
    expect(referencedExecutableScripts('python -u "release jobs/deploy_apply.py"')).toEqual(['release jobs/deploy_apply.py']);
    expect(referencedExecutableScripts("bash -lc 'python deploy_apply.py'")).toEqual(['deploy_apply.py']);
    expect(referencedExecutableScripts('python -c "print(1)"')).toEqual([]);
    expect(referencedExecutableScripts('python generated.txt')).toEqual(['generated.txt']);
    expect(referencedExecutableScripts('python - < "generated source.txt"')).toEqual(['generated source.txt']);
    expect(referencedExecutableScripts('python - <generated.py >output.txt')).toEqual(['generated.py']);
    expect(referencedExecutableScripts('python -m unittest discover')).toEqual([]);
    expect(referencedExecutableScripts('python -\ncat < data.txt')).toEqual([]);
    expect(referencedExecutableScripts('source generated.txt')).toEqual(['generated.txt']);
  });

  it('reads the Python file Blender runs as its script entrypoint', () => {
    expect(referencedExecutableScripts('"$ORKAS_VENV_ROOT/blender/5.3.1-darwin-arm64/Blender.app/Contents/MacOS/Blender" -b --factory-startup -Y --python-exit-code 1 -P blender/hero.py -- --stills 0,2'))
      .toEqual(['blender/hero.py']);
    expect(referencedExecutableScripts('& "C:\\Orkas\\blender\\blender.exe" -b --python "blender/hero shot.py" -- --render'))
      .toEqual(['blender/hero shot.py']);
    expect(referencedExecutableScripts('blender -b --python=blender/a.py')).toEqual(['blender/a.py']);
    // Lowercase -p is window geometry, --python-expr is inline code, and words after -- are the script's own.
    expect(referencedExecutableScripts('blender -b -p 0 0 640 480 --python-expr "print(1)" -- -P other.py')).toEqual([]);
    expect(referencedExecutableScripts('blenderish -P blender/a.py')).toEqual([]);
  });

  it.each([
    `code = '''db.execute("DELETE FROM dogs")'''\nPath('test_example.py').write_text(code)`,
    `code = r"""requests.post(url)\nssh.exec_command('systemctl restart api')\nsftp.put('a', 'b')"""\nPath('test_example.py').write_text(code)`,
    `const code = \`fetch(url, { method: "DELETE" });\`; fs.writeFileSync('example.js', code);`,
    String.raw`const code = 'it\'s an example: requests.post(url)';`,
    `code = '''# It's an example\n/* comment */ requests.patch(url)\n"""docstring"""\n'''`,
    `text = f'''{{db.execute("DELETE FROM dogs")}}'''`,
    'const text = `escaped: \\${requests.post(url)}`;',
  ])('does not treat generated source text as an executed mutation: %s', (source) => {
    expect(classifyExternalMutationScript(source)).toEqual([]);
  });

  it('keeps the D03 test insertion a file edit, even when the new test contains SQL writes', () => {
    const source = `from pathlib import Path
p = Path('tests/test_cli_insert.py')
s = p.read_text()
anchor = '''def test_insert():
    db.execute("create table dogs (id integer)")
'''
insert = '''def test_insert():
    db.execute("create table dogs (id integer)")
    db.execute("insert into dogs values (1)")
'''
if anchor not in s:
    raise SystemExit('anchor not found')
p.write_text(s.replace(anchor, insert, 1))`;
    expect(classifyExternalMutationScript(source)).toEqual([]);
  });

  it.each([
    `example = '''db.execute("SELECT * FROM dogs")'''\ndb.execute("DELETE FROM dogs")`,
    `example = '''sql = "SELECT * FROM dogs"'''\nsql = "DELETE FROM dogs"\ndb.execute(sql)`,
    `print(db.execute("DELETE FROM dogs"))`,
    `text = f'''result: {db.execute("DELETE FROM dogs")}'''`,
    'const text = `result: ${db.execute("DELETE FROM dogs")}`;',
    `exec('''db.execute("DELETE FROM dogs")''')`,
    `code = '''db.execute("DELETE FROM dogs")'''\nexec(code)`,
    `eval('db.execute("DELETE FROM dogs")')`,
    String.raw`text = f'''\{db.execute("DELETE FROM dogs")}'''`,
    'const text = `outer: ${`inner: ${db.execute("DELETE FROM dogs")}`}`;',
    `db.execute("""DELETE FROM dogs\nWHERE id=1""")`,
    `const count = 1; // don't change this\ndb.execute("DELETE FROM dogs")`,
  ])('still detects executed SQL, including interpolation and explicit code evaluation: %s', (source) => {
    expect(classifyExternalMutationScript(source)).toContainEqual({
      kind: 'database_write', action: 'delete', target: 'dogs',
    });
  });

  it('does not let an earlier example hide a later real HTTP write or upload', () => {
    expect(classifyExternalMutationScript(`example = '''requests.post(url); sftp.put('a', 'b')'''\nrequests.delete(url)`)).toEqual([
      { kind: 'external_api_write', action: 'DELETE' },
    ]);
    expect(classifyExternalMutationScript(`example = '''sftp.put('a', 'b')'''\nsftp.put('c', 'd')`)).toEqual([
      { kind: 'remote_file_write', action: 'upload' },
    ]);
  });
});

describe('external-mutation-risk › PowerShell header tables', () => {
  const read = (...words: string[]) => classifyExternalMutationCommand('invoke-restmethod', ['https://example.com/api', ...words]);
  const write = (action: string) => ({ kind: 'external_api_write', action });

  // 2026-12-20 review: every -Headers word rescanned the command from its start and rejoined
  // the rest of it, so 16,000 repeated tables (about 128k characters) held the main process
  // for more than a second.
  it.each([
    ['unclosed', ['-Headers', '@{a=1']],
    ['closed', ['-Headers', '@{a=1}']],
  ])('reads 16,000 %s tables in linear time and still sees the last one', (_shape, table) => {
    const tables = Array.from({ length: 16_000 }, () => table).flat();
    const started = Date.now();
    expect(read(...tables)).toBeNull();
    expect(read(...tables, '-Headers', '@{', 'X-HTTP-Method', '=', 'DELETE', '}')).toEqual(write('DELETE'));
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('judges each table by its own first override, closed or not', () => {
    // A later table can override the method after an earlier one named a read.
    expect(read('-Headers', '@{X-HTTP-Method=GET}', '-Headers', '@{X-HTTP-Method=DELETE}')).toEqual(write('DELETE'));
    expect(read('-Headers', '@{', 'X-HTTP-Method', '=', 'GET', '-Headers', '@{', 'X-Method-Override', '=', 'PUT')).toEqual(write('PUT'));
    // One table is read to its closing brace only, and a second entry in it does not count.
    expect(read('-Headers', '@{X-HTTP-Method=GET;', 'X-HTTP-Method-Override=DELETE}')).toBeNull();
    expect(read('-Headers', '@{a=1}', 'X-HTTP-Method=DELETE')).toBeNull();
    expect(read('-Headers', '@{', 'X-Request-Id', '=', 'DELETE', '}')).toBeNull();
    expect(read('-Headers')).toBeNull();
  });
});

describe('external-mutation-risk › quoted words', () => {
  // An unclosed double quote followed by backslash pairs made the word
  // patterns backtrack exponentially (seconds at 21 pairs, minutes at 24),
  // freezing the main process on every bash classification.
  const unclosed = `"${'\\\\'.repeat(21)} x`;

  it('finds script entrypoints after an unclosed quote in linear time', () => {
    const started = Date.now();
    expect(referencedExecutableScripts(`echo ${unclosed} ; python deploy_apply.py`)).toEqual(['deploy_apply.py']);
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('classifies a remote command after an unclosed quote in linear time', () => {
    const started = Date.now();
    expect(classifyExternalMutationCommand('ssh', ['host', `echo ${unclosed} ; rm -rf /srv/app`]))
      .toEqual({ kind: 'remote_command', action: 'rm', target: '/srv/app' });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('keeps the earlier word boundaries around escaped and unclosed quotes', () => {
    // A closed string keeps escaped quotes and separators inside it.
    expect(classifyExternalMutationCommand('ssh', ['host', 'echo "say \\"a; rm -rf /srv/app\\""'])).toBeNull();
    // An unclosed string still ends at its last escaped quote, as PowerShell
    // ends `"a\"`, so the command after it stays visible.
    expect(classifyExternalMutationCommand('ssh', ['host', 'echo "a\\" ; rm -rf /srv/app']))
      .toEqual({ kind: 'remote_command', action: 'rm', target: '/srv/app' });
    expect(referencedExecutableScripts('echo "a\\" ; python deploy_apply.py')).toEqual(['deploy_apply.py']);
    expect(referencedExecutableScripts('echo "a \\"b; python x.py\\"" ; python y.py')).toEqual(['y.py']);
  });
});
