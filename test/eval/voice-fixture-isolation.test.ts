import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

it('loads unrelated cases without a transcript but rejects incomplete transcription fixtures before dispatch', async () => {
  const reference = path.resolve('test/fixtures/voice/jfk.txt');
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file, options) => {
    if (file === reference) throw new Error('missing speech reference');
    return read(file, options);
  }) as typeof read);
  try {
    const { voiceInputs } = await import('../../eval/model-eval/regression/voice-studio-fixtures');
    expect(voiceInputs('commander')).toEqual({});
    expect(voiceInputs('voice-local-mix')['sources/first.wav']).toBeInstanceOf(Buffer);
    expect(() => voiceInputs('voice-transcribe-speech')).toThrow('missing speech reference');
    spy.mockRestore();
    expect(voiceInputs('voice-transcribe-speech')['sources/meeting.wav']).toBeInstanceOf(Buffer);
  } finally {
    spy.mockRestore();
  }
});
