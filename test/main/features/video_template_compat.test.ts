import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { compileVideoPage, deriveVideoTimeline, editableManifest, parseVideoManifest } from '../../../src/main/features/video_timeline';
import { storyboardView, timelineFromBoard } from '../../../src/main/features/video_storyboard';
import { revisionOf } from '../../../src/main/features/video_storyboard_view';

const sharedCatalog = process.env.ORKAS_VIDEO_TEMPLATES_DIR;
const catalog = sharedCatalog || path.resolve(__dirname, '../../fixtures/video-templates');
const localTemplates = ['a-window-seat', 'citrus-pour', 'courtyard-angles', 'fractions',
  'pancake-flip', 'tatami-tour', 'two-coats'];
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const folders = (root: string) => fs.readdirSync(root, { withFileTypes: true })
  .filter(e => e.isDirectory()).map(e => e.name).sort();

describe('production templates in the shared catalog', () => {
  it('preserves each cut, the compiled page, the frame boundaries and the full storyboard when reopening', () => {
    const references: string[] = [];
    const errors: string[] = [];
    let templates = 0, videos = 0, scenes = 0;
    if (!sharedCatalog) expect(folders(catalog)).toEqual(localTemplates);
    for (const name of folders(catalog)) {
      const root = path.join(catalog, name);
      if (sharedCatalog && !fs.existsSync(path.join(root, 'template.json'))) continue;
      const production = path.join(root, 'production');
      if (sharedCatalog && !fs.existsSync(production)) {
        references.push(name);
        expect(fs.statSync(path.join(root, 'preview', 'video.mp4')).size).toBeGreaterThan(0);
        continue;
      }
      templates++;
      const product = json(path.join(production, 'product.json'));
      for (const id of folders(path.join(production, 'videos'))) {
        videos++;
        const dir = path.join(production, 'videos', id);
        const original = editableManifest(json(path.join(dir, 'manifest.json')))!;
        const page = sharedCatalog
          ? { product, html: fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), baseHref: 'file:///catalog/' }
          : null;
        scenes += original.scenes.length;
        try {
          let migrated = original;
          if (original.schema_version === 3) {
            if (sharedCatalog) expect(fs.existsSync(path.join(production, 'template/fields.json'))).toBe(true);
            const history = path.join(dir, 'direction');
            const number = folders(history).filter(n => /^\d{6}$/.test(n)).at(-1)!;
            const { revision, ...data } = json(path.join(history, number, 'board.json'));
            expect(revisionOf(data)).toEqual(revision);
            migrated = timelineFromBoard(original, { data, revision }, id);
            expect(storyboardView(migrated, { data, revision })?.revision).toEqual(revision);
          }
          const cut = editableManifest(JSON.parse(JSON.stringify(migrated)))!;
          expect(cut.schema_version).toBe(4);
          const view = storyboardView(cut)!;
          expect(view.data.shots.map((shot: { id: string }) => shot.id)).toEqual(original.scenes.map(s => s.id));
          expect(view.data.shots.map((shot: { frames: number }) => shot.frames))
            .toEqual(deriveVideoTimeline(original).scenes.map(s => s.frameCount));
          expect(deriveVideoTimeline(cut)).toEqual(deriveVideoTimeline(original));
          expect(parseVideoManifest(cut)).toEqual(parseVideoManifest(original));
          if (page) expect(compileVideoPage({ ...page, manifest: cut })).toEqual(compileVideoPage({ ...page, manifest: original }));
        } catch (e) {
          errors.push(name + '/' + id + ': ' + String(e).slice(0, 160));
        }
      }
    }
    expect(errors).toEqual([]);
    if (sharedCatalog) {
      expect(templates).toBeGreaterThanOrEqual(150);
      expect(videos).toBeGreaterThanOrEqual(156);
      expect(scenes).toBeGreaterThanOrEqual(574);
      expect(references).toEqual(expect.arrayContaining(['coast', 'coffee', 'florist', 'lunar', 'overview', 'perfume']));
    } else {
      expect(templates).toBe(localTemplates.length);
      expect(videos).toBe(localTemplates.length);
      expect(scenes).toBeGreaterThanOrEqual(videos);
    }
  }, 90_000);
});
