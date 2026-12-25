import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { appendJsonlAtomic, readJsonlAppendRecord } from '../../src/main/storage';
import { indexedJsonlStampFromStat } from '../../src/main/util/indexed-jsonl';
it.each(['finalized', 'replaced', 'missing'] as const)(
  'keeps the last Windows append bound to its own file when the writer closes (%s)',
  async outcome => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'append-close-'));
    const file = path.join(root, 'messages.jsonl');
    const user = { id: 'u', from: 'user', text: 'question' };
    const answer = { id: 'a', from: 'agent', text: 'answer' };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const open = fs.promises.open.bind(fs.promises);
    try {
      const first = await appendJsonlAtomic(file, user, true);
      // Windows may publish the final write time only when the writer closes.
      Object.defineProperty(process, 'platform', { value: 'win32' });
      let appendStamp: string | undefined;
      let appendIdentity: { dev: number; ino: number } | undefined;
      const spy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          const own = await handle.stat();
          appendStamp = indexedJsonlStampFromStat(own);
          appendIdentity = { dev: own.dev, ino: own.ino };
          await close();
          if (outcome === 'finalized') fs.utimesSync(file, 1600000000, 1600000000);
          if (outcome === 'missing') fs.unlinkSync(file);
          if (outcome === 'replaced') {
            fs.writeFileSync(file + '.new', fs.readFileSync(file, 'utf8').replace('answer', 'edited'));
            fs.renameSync(file + '.new', file);
          }
        };
        return handle;
      });
      syncBuiltinESMExports();
      const result = await appendJsonlAtomic(file, answer, true).finally(() => {
        Object.defineProperty(process, 'platform', platform);
        spy.mockRestore();
        syncBuiltinESMExports();
      });
      expect(result.msgIndex).toBe(1);
      expect(result.source).toMatchObject({
        ...appendIdentity, offset: first.source!.size, bytes: Buffer.byteLength(JSON.stringify(answer) + '\n'),
      });
      if (outcome === 'finalized') {
        const fileStat = fs.statSync(file);
        expect(result.source!.stamp).toBe(indexedJsonlStampFromStat(fileStat));
        expect(result.source!.mtime).toBe(fileStat.mtimeMs);
        await expect(readJsonlAppendRecord(result.source!)).resolves.toEqual(answer);
      } else {
        expect(result.source!.stamp).toBe(appendStamp);
        await expect(readJsonlAppendRecord(result.source!)).rejects.toThrow();
        if (outcome === 'replaced') {
          expect(result.source!.ino).not.toBe(fs.statSync(file).ino);
          expect(fs.readFileSync(file, 'utf8')).toContain('edited');
        } else {
          expect(fs.existsSync(file)).toBe(false);
        }
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
