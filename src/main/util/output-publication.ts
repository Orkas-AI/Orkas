import * as path from 'node:path';
import { chatMediaLocalUrl } from './chat-media-url';

/** A host prefilter can reject the whole request before the owner sees it. */
export type OutputPublicationCallback = (paths: string[], options?: { hadRequestedPaths: true }) => string[] | Promise<string[]>;

/** The owner validates eligibility; a receipt never adds unrequested files. */
export function outputPublicationReceipt(requested: readonly string[], accepted: readonly string[]) {
  const acceptedSet = new Set(accepted.map(file => path.resolve(file)));
  const outputs = [...new Set(requested)].filter(file => acceptedSet.has(file))
    .map(file => ({ path: file, url: chatMediaLocalUrl(file) }));
  return {
    evidence_scope: 'turn_output_selection',
    selection_complete: outputs.length === requested.length,
    published: outputs.length,
    requested: requested.length,
    outputs,
    ...(requested.length > 0 && outputs.length === 0 && {
      status: 'incomplete' as const,
      next_action: 'No requested file was published. Check the paths and select eligible files produced during this turn.',
    }),
  };
}
