import { isIP } from 'node:net';
import path from 'node:path';

export function recordedReplayPythonEnv(origins: readonly string[]) {
  const hosts = origins.map(origin => new URL(origin).hostname)
    .filter(host => !isIP(host.replace(/^\[|\]$/g, '')) && host !== 'localhost');
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    PYTHONPATH: path.resolve(__dirname, '../fixtures/seo-replay'),
    ORKAS_TEST_REPLAY_HOSTS: JSON.stringify([...new Set(hosts)]),
  };
}
