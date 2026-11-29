import type {
  ActionResult,
  ArticleChanges,
  ArticleContext,
  ClockPort,
  FetchPort,
  NotificationPort,
  AsyncRuleStoragePort,
  RuleCommit,
} from './ports.js';
import type { RuleAction, RuleRecord } from './types/rules.js';

export function changeArticle(action: RuleAction, changes: ArticleChanges, clock: ClockPort) {
  switch (action.type) {
    case 'star':
      changes.starredAt = clock.now();
      break;
    case 'mark_read':
      changes.readAt = clock.now();
      break;
    case 'hide':
      changes.hidden = true;
      break;
    case 'highlight':
      changes.highlightColor = action.color;
      break;
    case 'feature_in_brew':
    case 'exclude_from_brew':
      changeBrewFeature(action, changes);
      break;
  }
}
function changeBrewFeature(
  action: Extract<RuleAction, { type: 'feature_in_brew' | 'exclude_from_brew' }>,
  changes: ArticleChanges,
) {
  if (action.type === 'exclude_from_brew') {
    changes.excludedFromBrew = true;
    changes.featuredInBrew = false;
    changes.featuredBrewIds = [];
    changes.clearBrewFeatures = true;
  } else {
    if (action.brewConfigId === undefined) changes.featuredInBrew = true;
    else
      changes.featuredBrewIds = [
        ...new Set([...(changes.featuredBrewIds ?? []), action.brewConfigId]),
      ];
    changes.excludedFromBrew = false;
  }
}
const missingBrewMessage = 'The destination Brew is no longer available. Choose another Brew.';
/** Rebuild only deferred Brew effects after a rolled-back commit. Never replay external work. */
export function reconcileMissingBrewTargets(value: RuleCommit, existing: number[]): boolean {
  const present = new Set(existing),
    missing = new Set(value.changes.featuredBrewIds?.filter((id) => !present.has(id)));
  if (!missing.size) return false;
  value.results.forEach((result, index) => {
    if (
      result.ok &&
      result.type === 'feature_in_brew' &&
      result.brewConfigId !== undefined &&
      missing.has(result.brewConfigId)
    )
      value.results[index] = { ...result, ok: false, error: missingBrewMessage };
  });
  for (const key of [
    'featuredInBrew',
    'excludedFromBrew',
    'featuredBrewIds',
    'clearBrewFeatures',
  ] as const)
    delete value.changes[key];
  for (const result of value.results) {
    if (!result.ok) continue;
    if (result.type === 'feature_in_brew')
      changeBrewFeature({ type: result.type, brewConfigId: result.brewConfigId }, value.changes);
    else if (result.type === 'exclude_from_brew')
      changeBrewFeature({ type: result.type }, value.changes);
  }
  return true;
}
export async function checkFeatureTarget(action: RuleAction, storage: AsyncRuleStoragePort) {
  if (
    action.type === 'feature_in_brew' &&
    action.brewConfigId !== undefined &&
    (!Number.isSafeInteger(action.brewConfigId) ||
      action.brewConfigId < 1 ||
      !(await storage.hasBrewConfig?.(action.brewConfigId)))
  )
    throw new Error(missingBrewMessage);
}
export function actionSuccess(action: RuleAction): ActionResult {
  return {
    type: action.type,
    ok: true,
    ...(action.type === 'feature_in_brew' && action.brewConfigId !== undefined
      ? { brewConfigId: action.brewConfigId }
      : {}),
  };
}
export function actionFailure(action: RuleAction, error: unknown): ActionResult {
  return {
    type: action.type,
    ok: false,
    error: error instanceof Error ? error.message : 'Action failed',
  };
}
export async function externalRuleAction(
  action: Extract<RuleAction, { type: 'notify' | 'webhook' }>,
  rule: RuleRecord,
  context: ArticleContext,
  network: FetchPort,
  notifications: NotificationPort,
): Promise<void> {
  if (action.type === 'notify') {
    await notifications.notify({ id: context.id, title: context.title, url: context.url });
    return;
  }
  const payload = JSON.stringify({
    article: { id: context.id, title: context.title, url: context.url },
    rule: { id: rule.id, name: rule.name },
  });
  let lastError = 'Webhook failed';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await network.fetch(action.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Webhook failed';
    }
  }
  throw new Error(lastError);
}
