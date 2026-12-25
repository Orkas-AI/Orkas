// Shared interactions for the two independent canvas editors. Each host checks its own
// persisted cut and request history after the interaction.
import { expect, type Locator } from '@playwright/test';

type Canvas = {
  face: (key: string) => Locator;
  act: (action: string) => Locator;
  field: (name: string) => Locator;
  note: Locator;
};

export const chartWords = ['North', '12%', 'South', '12%'];

export async function editRepeatedLabel({ face, act, field, note }: Canvas) {
  await face('scene:open').click();
  await expect(field('text')).toHaveCount(3);
  await expect(act('words')).toHaveCount(0);
  await face('scene:end').click();
  const row = act('words');
  await expect(row).toHaveText('4 lines');
  await expect(field('text')).toHaveCount(0);
  await row.press('Enter');
  await expect(act('note-back')).toBeFocused();
  const north = note.getByLabel('Words 2', { exact: true });
  const south = note.getByLabel('Words 4', { exact: true });
  await north.fill('Discard this');
  await north.press('Escape');
  await expect(north).toHaveValue('12%');
  await expect(note).toBeFocused();
  await note.press('Escape');
  await expect(row).toBeFocused();
  await row.press('Escape');
  await expect(note).toBeHidden();
  await expect(face('scene:end')).toBeFocused();

  await face('scene:end').press('Enter');
  await row.press('Enter');
  await expect(south).toHaveValue('12%');
  await south.fill('18%');
  await south.press('Enter');
}
