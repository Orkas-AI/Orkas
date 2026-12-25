/** Optional argv capabilities come from command help, including vendor backports.
 * Mandatory protocol minimums live in version.ts. */
import type { LocalCliType } from './registry.js';

export const CLI_TASK_HELP_ARGS: Partial<Record<LocalCliType, readonly string[]>> = {
  claude: ['--help'], opencode: ['run', '--help'], openclaw: ['agent', '--help'],
};
export function cliSupportsFlag(flags: readonly string[] | undefined, flag: string): boolean {
  return !!flags?.includes(flag);
}
/** Optional reasoning controls use the CLI's native default when its command
 * does not expose that control. Explicit model selection has different semantics
 * and must be preserved or resolved through a supported model-selection API. */
export function adaptCliRuntimeOverrides(cli: LocalCliType, options: {
  modelOverride?: string; thinkingLevel?: string; cliFlags?: readonly string[];
}): { modelOverride?: string; thinkingLevel?: string } {
  const effort = cli === 'claude' ? '--effort' : cli === 'opencode' ? '--variant' : '--thinking';
  return { modelOverride: options.modelOverride,
    thinkingLevel: CLI_TASK_HELP_ARGS[cli] && !cliSupportsFlag(options.cliFlags, effort)
      ? undefined : options.thinkingLevel };
}
export function unsupportedCliOverride(cli: LocalCliType, options: {
  modelOverride?: string; thinkingLevel?: string; cliFlags?: readonly string[];
}): string | null {
  if (!CLI_TASK_HELP_ARGS[cli]) return null;
  if (options.modelOverride && !cliSupportsFlag(options.cliFlags, '--model')) return '--model';
  return null;
}
