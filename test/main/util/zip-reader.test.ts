import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';
import { checkZipSize, readZip } from '../../../src/main/util/zip-reader';

function archive(files: Record<string, string | Buffer>): Buffer {
  const zip = new AdmZip();
  for (const [name, value] of Object.entries(files)) zip.addFile(name, Buffer.from(value));
  return zip.toBuffer();
}

// The generated fixtures have no archive comment. Change both headers where
// needed so malformed names and wrong sizes survive the fixture writer.
function first(bytes: Buffer) {
  const central = bytes.readUInt32LE(bytes.length - 6);
  const local = bytes.readUInt32LE(central + 42);
  return { central, local, data: local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28) };
}

describe('ordinary ZIP attachments', () => {
  it('lists files with their full names and reads only the exact requested entry', async () => {
    const name = '资料/需求.txt';
    const text = Buffer.from('完整的创建说明');
    const bytes = archive({ '资料/': '', [name]: text, '旧版/需求.txt': 'old', 'empty.txt': '' });
    const before = Buffer.from(bytes);
    const result = await readZip(bytes);
    expect(result.kind).toBe('directory');
    if (result.kind !== 'directory') throw new Error('Expected directory');
    expect(result.entries.map(e => e.name).sort()).toEqual(['empty.txt', '旧版/需求.txt', name]);
    expect(result.entries.find(e => e.name === name)).toEqual({
      name, size: text.length, compressedSize: expect.any(Number),
    });
    await expect(readZip(bytes, '需求.txt')).rejects.toMatchObject({ code: 'E_ZIP_ENTRY_NOT_FOUND' });
    await expect(readZip(bytes, name)).resolves.toEqual({ kind: 'entry', name, data: text });
    await expect(readZip(bytes, 'empty.txt')).resolves.toMatchObject({ data: Buffer.alloc(0) });
    expect(bytes).toEqual(before);
  });

  it('reads stored files from another writer and verifies their CRC', async () => {
    // Python zipfile ZIP_STORED with one sample.txt containing "plain".
    const bytes = Buffer.from(
      'UEsDBBQAAAAAAAAAIQDPYiAZBQAAAAUAAAAKAAAAc2FtcGxlLnR4dHBsYWluUEsBAhQAFAAAAAAAAAAhAM9iIBkFAAAABQAAAAoAAAAAAAAAAAAAAIABAAAAAHNhbXBsZS50eHRQSwUGAAAAAAEAAQA4AAAALQAAAAAA',
      'base64',
    );
    await expect(readZip(bytes, 'sample.txt')).resolves.toMatchObject({ data: Buffer.from('plain') });
    bytes[first(bytes).data] ^= 1;
    await expect(readZip(bytes, 'sample.txt')).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
  });

  it('reads legacy GBK file names only when the ZIP does not declare UTF-8', async () => {
    const bytes = archive({ 'name.txt': 'plain' });
    const { central, local } = first(bytes);
    const gbk = Buffer.from('cbb5c3f7', 'hex'); // 说明
    gbk.copy(bytes, central + 46);
    gbk.copy(bytes, local + 30);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_UNSUPPORTED' });
    bytes.writeUInt16LE(0, central + 8);
    bytes.writeUInt16LE(0, local + 6);
    await expect(readZip(bytes, '说明.txt')).resolves.toMatchObject({ data: Buffer.from('plain') });
  });

  it('requires consistent checksums unless a streaming writer deferred the local CRC and sizes', async () => {
    const bytes = archive({ 'note.txt': 'ok' });
    const { central, local } = first(bytes);
    bytes[local + 14] ^= 1;
    await expect(readZip(bytes, 'note.txt')).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
    bytes[local + 6] |= 8;
    bytes[central + 8] |= 8;
    bytes.fill(0, local + 14, local + 26);
    await expect(readZip(bytes, 'note.txt')).resolves.toMatchObject({ data: Buffer.from('ok') });
  });

  it('leaves unrelated payloads compressed and rejects only the damaged payload on read', async () => {
    const bytes = archive({ 'bad.txt': 'bad', 'good.txt': 'ok' });
    bytes[first(bytes).data] = 0xff;
    await expect(readZip(bytes)).resolves.toMatchObject({ kind: 'directory' });
    await expect(readZip(bytes, 'good.txt')).resolves.toMatchObject({ data: Buffer.from('ok') });
    await expect(readZip(bytes, 'bad.txt')).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
  });

  it.each(['../notes', '..\\notes', '/private', 'C:/notes', 'bad\0name'])('rejects unsafe archive names (%j)', async name => {
    const bytes = archive({ 'name.txt': 'document' });
    const { local, central } = first(bytes);
    bytes.write(name, local + 30);
    bytes.write(name, central + 46);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_UNSAFE' });
  });

  it('rejects duplicate paths, symlinks and name disagreement across headers', async () => {
    const bytes = archive({ '1.txt': 'one', '2.txt': 'two' });
    const { local, central } = first(bytes);
    bytes.write('2.txt', local + 30);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
    bytes.write('2.txt', central + 46);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
    bytes.write('1.txt', central + 46);
    bytes.write('1.txt', local + 30);
    bytes.writeUInt16LE(0o120777, central + 40);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_UNSAFE' });
  });

  it('distinguishes encrypted, unsupported and truncated input without exposing raw parser errors', async () => {
    const bytes = archive({ 'private.txt': 'private' });
    const { central } = first(bytes);
    bytes[central + 8] |= 1;
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_ENCRYPTED', message: expect.stringMatching(/unencrypted/i) });
    bytes[central + 8] &= ~1;
    bytes.writeUInt16LE(12, central + 10);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_UNSUPPORTED' });
    await expect(readZip(bytes.subarray(0, -1))).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
  });

  it('caps compressed input and entry count before loading the directory', async () => {
    const limit = 8 * 1024 * 1024;
    expect(() => checkZipSize(limit)).not.toThrow();
    await expect(readZip(Buffer.alloc(limit + 1))).rejects.toMatchObject({ code: 'E_ZIP_LIMIT' });
    const bytes = archive(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [String(i), ''])));
    const listing = await readZip(bytes);
    expect(listing.kind === 'directory' && listing.entries.length).toBe(500);
    bytes.writeUInt16LE(501, bytes.length - 14);
    bytes.writeUInt16LE(501, bytes.length - 12);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_LIMIT' });
  });

  it('bounds the declared total as well as the output of the selected member', async () => {
    const bytes = archive({ 'a.txt': 'small', 'b.txt': 'b' });
    const { local, central } = first(bytes);
    function setSize(size: number) {
      bytes.writeUInt32LE(size, central + 24);
      bytes.writeUInt32LE(size, local + 22);
    }
    setSize(64 * 1024 * 1024 - 1);
    await expect(readZip(bytes, 'b.txt')).resolves.toMatchObject({ data: Buffer.from('b') });
    await expect(readZip(bytes, 'a.txt')).rejects.toMatchObject({ code: 'E_ZIP_LIMIT' });
    setSize(64 * 1024 * 1024);
    await expect(readZip(bytes)).rejects.toMatchObject({ code: 'E_ZIP_LIMIT' });
    setSize(0);
    await expect(readZip(bytes, 'a.txt')).rejects.toMatchObject({ code: 'E_ZIP_INVALID' });
  });

  it('returns all bytes at the single-file limit and rejects an oversized member before inflation', async () => {
    const source = Buffer.alloc(8 * 1024 * 1024, 65);
    const bytes = archive({ 'at-limit.txt': source });
    const result = await readZip(bytes, 'at-limit.txt');
    expect(result.kind === 'entry' && result.data.equals(source)).toBe(true);
    const { local, central } = first(bytes);
    bytes.writeUInt32LE(source.length + 1, central + 24);
    bytes.writeUInt32LE(source.length + 1, local + 22);
    await expect(readZip(bytes, 'at-limit.txt')).rejects.toMatchObject({ code: 'E_ZIP_LIMIT' });
  });
});
