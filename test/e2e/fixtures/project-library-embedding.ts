import path from 'node:path';
import type { EmbedChannel } from '../../../src/main/features/kb_embed';
import type { OrkasTestApp } from './orkas';

export async function installProjectLibraryEmbeddingFixture(orkas: OrkasTestApp, topicWords: string[] = []): Promise<void> {
  if (!orkas.electronApp) throw new Error('Orkas Electron app is unavailable');
  await orkas.electronApp.evaluate((_electron, { main, topicWords }) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const { VS_DIM } = req(`${main}/features/vec_store.ts`) as typeof import('../../../src/main/features/vec_store');
    const { _setEmbedChannelFactoryForTest } = req(`${main}/features/kb_embed.ts`) as typeof import('../../../src/main/features/kb_embed');
    const { createHash } = req('node:crypto') as typeof import('node:crypto');
    // The search case supplies the vocabulary of its synthetic topic. Its document
    // and paraphrased queries share a dimension. Unrelated text hashes outside it.
    function embed(text: string): number[] {
      const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
      const onTopic = topicWords.length === 0 || topicWords.some(word => words.has(word));
      const dimension = onTopic ? 0 : 1 + createHash('sha256').update(text).digest().readUInt32BE() % (VS_DIM - 1);
      const vector = Array<number>(VS_DIM).fill(0);
      vector[dimension] = 1;
      return vector;
    }
    // Provide deterministic worker replies while the real indexer extracts and persists each chunk.
    _setEmbedChannelFactoryForTest((): EmbedChannel => {
      let receive: (reply: unknown) => void;
      return {
        onMessage(callback) { receive = callback; },
        onExit() {},
        kill() {},
        postMessage(message) {
          const { id, type, texts } = message as { id: number; type: string; texts: string[] };
          if (type !== 'embed' || !texts.length) throw new Error('Expected a non-empty embedding request');
          const vectors = texts.map(embed);
          queueMicrotask(() => receive({ id, ok: true, vectors }));
        },
      };
    });
  }, { main: path.resolve(__dirname, '../../../src/main'), topicWords });
}

export async function installNonModelLibraryEmbedding(app: OrkasTestApp, topicWords: string[] = []): Promise<void> {
  if (process.env.ORKAS_E2E_FORBID_REAL_EMBEDDING === '1') {
    await installProjectLibraryEmbeddingFixture(app, topicWords);
  }
}
