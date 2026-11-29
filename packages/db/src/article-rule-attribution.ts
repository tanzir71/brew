import type { ArticleRuleAttribution } from '../../core/src/types/api.js';
import type { ActionResult } from '../../core/src/ports.js';
import type { SqlQuery } from './reader-queries.js';

export interface ArticleAttributionRow {
  id: number;
  name: string;
  actions: string;
  featuredBrews: string;
  globalFeature: number;
}
const safeActions =
  "CASE WHEN json_valid(l.actions_taken_json) THEN CASE WHEN json_type(l.actions_taken_json)='array' THEN l.actions_taken_json ELSE '[]' END ELSE '[]' END";
const safeEntry = "CASE WHEN e.type='object' THEN e.value ELSE '{}' END";
export const articleRuleReferenceSql = `SELECT json_object('id',r.id,'name',r.name) FROM rule_logs l JOIN rules r ON r.id=l.rule_id
 WHERE l.article_id=a.id AND EXISTS(SELECT 1 FROM json_each(${safeActions}) e WHERE json_extract(${safeEntry},'$.type')='highlight' AND json_extract(${safeEntry},'$.ok')=1)
 ORDER BY l.executed_at DESC,l.id DESC LIMIT 1`;
/** Execution results, rather than an edited definition, describe what changed this item. */
export function articleAttributionQuery(id: number): SqlQuery {
  return {
    sql: `SELECT r.id,r.name,l.actions_taken_json AS actions,
      (SELECT json_group_array(json_object('id',b.id,'name',b.name)) FROM article_brew_features bf JOIN brew_configs b ON b.id=bf.brew_config_id
       WHERE bf.article_id=a.id AND a.excluded_from_brew=0 AND bf.brew_config_id IN
        (SELECT json_extract(${safeEntry},'$.brewConfigId') FROM json_each(${safeActions}) e
         WHERE json_extract(${safeEntry},'$.type')='feature_in_brew' AND json_extract(${safeEntry},'$.ok')=1)) AS featuredBrews,
      (a.featured_in_brew=1 AND a.excluded_from_brew=0) AS globalFeature
      FROM rule_logs l JOIN rules r ON r.id=l.rule_id JOIN articles a ON a.id=l.article_id
      WHERE l.article_id=? AND a.highlight_color IS NOT NULL AND EXISTS
       (SELECT 1 FROM json_each(${safeActions}) e WHERE json_extract(${safeEntry},'$.type')='highlight' AND json_extract(${safeEntry},'$.ok')=1)
      ORDER BY l.executed_at DESC,l.id DESC LIMIT 1`,
    values: [id],
  };
}
export function articleAttribution(
  row: ArticleAttributionRow | null | undefined,
): ArticleRuleAttribution | undefined {
  if (!row) return undefined;
  const actions = JSON.parse(row.actions) as ActionResult[];
  return {
    id: row.id,
    name: row.name,
    featuredBrews: JSON.parse(row.featuredBrews),
    ...(row.globalFeature &&
    actions.some(
      (a) =>
        a &&
        typeof a === 'object' &&
        a.ok &&
        a.type === 'feature_in_brew' &&
        a.brewConfigId === undefined,
    )
      ? { featuredInAllBrews: true as const }
      : {}),
  };
}
