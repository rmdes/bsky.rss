import {
  counterNames,
  emptyBotCounters,
  type BotCounters,
  type BotOperationalSnapshot,
} from './botOperations.ts';
import {formatBytesAsMegabytes} from './memoryLog.ts';

export function sumBotCounters(states: readonly BotOperationalSnapshot[]): BotCounters {
  const totals = emptyBotCounters();
  for (const state of states) {
    for (const name of counterNames) totals[name] += state.counters[name];
  }
  return totals;
}

export function subtractBotCounters(current: BotCounters, previous: BotCounters): BotCounters {
  const delta = emptyBotCounters();
  for (const name of counterNames) delta[name] = current[name] - previous[name];
  return delta;
}

export function formatFleetIntervalSummary(input: {
  delta: BotCounters;
  queueDepth: number;
  failingBotIds: readonly string[];
  rssBytes: number;
  ogQueueDepth: number;
  imageQueueDepth: number;
}): string {
  const feedAttempts = input.delta.feedPollSucceeded + input.delta.feedPollFailed;
  const terminalPosts = input.delta.postSucceeded + input.delta.postUncertain;
  const postOutcomes = [
    ratio(input.delta.postSucceeded, terminalPosts),
    ...(input.delta.postDeferred === 0
      ? []
      : [count(input.delta.postDeferred, 'deferred', 'deferred')]),
    ...(input.delta.postException === 0
      ? []
      : [count(input.delta.postException, 'exception', 'exceptions')]),
  ].join(', ');

  return [
    `5m: feeds ${ratio(input.delta.feedPollSucceeded, feedAttempts)}`,
    `OG ${ratio(input.delta.openGraphSucceeded, input.delta.openGraphAttempted)}, ${count(input.delta.openGraphFallback, 'fallback', 'fallbacks')}`,
    `posts ${postOutcomes}`,
    `${input.delta.policySkipped} policy-skipped`,
    `queue ${input.queueDepth}`,
    ...(input.ogQueueDepth === 0 ? [] : [count(input.ogQueueDepth, 'OG queued', 'OG queued')]),
    ...(input.imageQueueDepth === 0
      ? []
      : [count(input.imageQueueDepth, 'image queued', 'image queued')]),
    count(input.failingBotIds.length, 'feed failing', 'feeds failing') +
      failingBotList(input.failingBotIds),
    `RSS ${formatBytesAsMegabytes(input.rssBytes)}`,
  ].join(' · ');
}

// Names the failing bots, so a feed that stays down is never just an anonymous count.
function failingBotList(botIds: readonly string[]): string {
  if (botIds.length === 0) return '';
  const shown = botIds.slice(0, 10);
  const more = botIds.length > shown.length ? [`+${botIds.length - shown.length} more`] : [];
  return ` (${[...shown, ...more].join(', ')})`;
}

function ratio(successful: number, attempted: number): string {
  return attempted === 0 ? 'n/a' : `${successful}/${attempted} ok`;
}

function count(value: number, singular: string, plural: string): string {
  return `${value} ${value === 1 ? singular : plural}`;
}
