import * as path from 'node:path';
import { chatMediaLocalUrl } from './chat-media-url';

export type OutputRejectionReason = 'not_registered_this_turn' | 'file_unavailable' | 'version_changed'
  | 'outside_allowed_scope' | 'creation_not_verified' | 'image_candidate';
export interface OutputPublicationOptions {
  /** A host prefilter can reject the whole request before the owner sees it. */
  hadRequestedPaths?: true;
  /** Request-local evidence from the owner, never an additional file probe. */
  rejections?: Map<string, OutputRejectionReason>;
}
export type OutputPublicationCallback = (paths: string[], options?: OutputPublicationOptions) => string[] | Promise<string[]>;

/** The owner validates eligibility; a receipt never adds unrequested files. */
export function outputPublicationReceipt(requested: readonly string[], accepted: readonly string[],
  rejections?: ReadonlyMap<string, OutputRejectionReason>) {
  const unique = [...new Set(requested)];
  const acceptedSet = new Set(accepted.map(file => path.resolve(file)));
  const rejected = unique.filter(file => !acceptedSet.has(file))
    .map(file => ({ index: requested.indexOf(file), reason: rejections?.get(file) ?? 'not_eligible' }));
  const outputs = unique.filter(file => acceptedSet.has(file))
    .map(file => ({ path: file, url: chatMediaLocalUrl(file) }));
  return {
    evidence_scope: 'turn_output_selection',
    selection_complete: rejected.length === 0,
    published: outputs.length,
    requested: unique.length,
    outputs,
    ...(rejected.length > 0 && { rejected }),
    ...(rejected.length > 0 && outputs.length === 0 && { status: 'incomplete' as const }),
  };
}
