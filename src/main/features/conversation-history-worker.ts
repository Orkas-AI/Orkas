import { readConversationTurnPage, purgeConversationTurnIndex } from './conversation-turn-index';
import { parentPort } from 'node:worker_threads';
import { readJsonlPageWithOffsets } from '../storage';
import { persistedCodexOutputCitations, storedProducedPaths } from './local_agents/public-output';
import type { GroupMessage } from './group_chat/visibility';
import type { HistoryCommand, ProducedPathPage, ProducedPathRecord } from './conversation-history-client';
import { readConversationHistoryPage, readConversationHistoryWindow, readConversationHistoryWindowAtMessage,
  projectConversationHistoryRecords, purgeConversationHistoryCache, readConversationProcessPage } from './conversation_history_cache';

const PRODUCED_PATH_FIELDS = new Set(['from', 'deleted_at', 'produced', 'text']);

async function readProducedPaths(command: HistoryCommand): Promise<ProducedPathPage> {
  const paged = command.kind === 'produced-paths-page';
  const page = await readJsonlPageWithOffsets<ProducedPathRecord>(command.sourceFile, command.limit, command.before, {
    strict: paged,
    skipInvalidRecords: true,
    project: {
      fields: PRODUCED_PATH_FIELDS,
      record: value => {
        const message = value as GroupMessage | null;
        if (!message || message.deleted_at) return undefined;
        return {
          stored: storedProducedPaths(message.produced),
          cited: message.from === 'user' ? [] : persistedCodexOutputCitations(message.text),
        };
      },
    },
  });
  const records = page.entries.map(({ record }) => record);
  return {
    records: paged ? records.filter(row => row.stored.length || row.cited.length) : records,
    nextCursor: page.nextCursor,
  };
}

let tail = Promise.resolve();
parentPort!.on('message', (command: HistoryCommand & { id: number }) => {
  tail = tail.then(async () => {
    try {
      let value: unknown;
      if (command.kind === 'produced-paths') value = (await readProducedPaths(command)).records;
      else if (command.kind === 'produced-paths-page') value = await readProducedPaths(command);
      else if (command.kind === 'process-page') value = await readConversationProcessPage(command.userId, command.sourceFile, command.processRef!, command.processCursor, command.messageId);
      else if (command.kind === 'turns') value = await readConversationTurnPage(command.userId, command.cid!, command.sourceFile, command.before, command.projectIdHint);
      else if (command.kind === 'turn-purge') value = await purgeConversationTurnIndex(command.userId, command.cid!);
      else if (command.kind === 'page') value = await readConversationHistoryPage(command.userId, command.sourceFile, command.limit!, command.before);
      else if (command.kind === 'window') value = await readConversationHistoryWindow(command.userId, command.sourceFile, command.start!, command.limit, command.after);
      else if (command.kind === 'window-at-message') value = await readConversationHistoryWindowAtMessage(command.userId, command.sourceFile, command.messageId!, command.limit);
      else if (command.kind === 'project') value = projectConversationHistoryRecords(command.userId, command.sourceFile, command.records!);
      else if (command.kind === 'purge') value = await purgeConversationHistoryCache(command.userId, command.sourceFile,
        { onlyIfSourceMissing: command.onlyIfSourceMissing });
      else if (command.kind === 'deleted-cache-candidates') {
        const { findDeletedConversationHistorySources } = require('./conversation-history-maintenance') as typeof import('./conversation-history-maintenance');
        value = await findDeletedConversationHistorySources(command.userId);
      } else if (command.kind === 'cli-deleted-purge') {
        const { purgeDeletedArchives } = require('./local_agents/deleted-archives') as typeof import('./local_agents/deleted-archives');
        value = await purgeDeletedArchives(command.userId, command.cliFinished!);
      } else if (command.kind === 'cli-events-purge') {
        const { purgeCompletedRunEvents } = require('./local_agents/persist') as typeof import('./local_agents/persist');
        const { cliTranscript, cliTranscriptIdentity } = command;
        let sourceUnchanged: (() => boolean) | undefined;
        if (cliTranscript && cliTranscriptIdentity) {
          const { cliTranscriptUnchanged } = require('./local_agents/archive-maintenance') as typeof import('./local_agents/archive-maintenance');
          sourceUnchanged = () => cliTranscriptUnchanged(cliTranscript, cliTranscriptIdentity);
        }
        value = await purgeCompletedRunEvents(command.userId, command.cliArchive!, sourceUnchanged);
      } else if (command.kind === 'cli-archive-inventory' || command.kind === 'cli-archive-batch' || command.kind === 'cli-archive-verify') {
        const maintenance = require('./local_agents/archive-maintenance') as typeof import('./local_agents/archive-maintenance');
        if (command.kind === 'cli-archive-inventory') value = await maintenance.listOldCliArchiveInventory(command.userId);
        else if (command.kind === 'cli-archive-batch') value = await maintenance.readOldCliArchiveBatch(command.userId, command.cliArchiveIds!);
        else value = await maintenance.verifySettledCliArchives(command.userId, command.cliTranscript!, command.cliArchives!, command.cliReceiptScan);
      } else throw new Error('Unknown history operation');
      parentPort!.postMessage({ id: command.id, ok: true, value });
    } catch {
      parentPort!.postMessage({ id: command.id, ok: false });
    }
  });
});
