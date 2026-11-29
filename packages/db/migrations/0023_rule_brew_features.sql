CREATE TABLE article_brew_features (
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  brew_config_id INTEGER NOT NULL REFERENCES brew_configs(id) ON DELETE CASCADE,
  PRIMARY KEY(article_id, brew_config_id)
);
CREATE INDEX article_brew_features_brew ON article_brew_features(brew_config_id, article_id);
CREATE INDEX rule_logs_article_executed ON rule_logs(article_id, executed_at, id);

-- Generated from the shared journal trigger builder for atomic SQL owners.
CREATE TRIGGER IF NOT EXISTS "brew_persistent_action_article_brew_features_INSERT" AFTER INSERT ON main."article_brew_features" WHEN json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id') IS NOT NULL   BEGIN
          INSERT INTO agent_action_changes(action_id,table_name,key_json,before_json,after_json)
          VALUES(json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id'),'article_brew_features',json_object('article_id',NEW."article_id",'brew_config_id',NEW."brew_config_id"),NULL,json_object('article_id',NEW."article_id",'brew_config_id',NEW."brew_config_id"));  END;

CREATE TRIGGER IF NOT EXISTS "brew_persistent_action_article_brew_features_UPDATE" AFTER UPDATE ON main."article_brew_features" WHEN json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id') IS NOT NULL  AND (OLD."article_id" IS NOT NEW."article_id" OR OLD."brew_config_id" IS NOT NEW."brew_config_id") BEGIN
          INSERT INTO agent_action_changes(action_id,table_name,key_json,before_json,after_json)
          VALUES(json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id'),'article_brew_features',json_object('article_id',NEW."article_id",'brew_config_id',NEW."brew_config_id"),(SELECT json_group_object(json_extract(entry.value,'$.name'),json_extract(entry.value,'$.value')) FROM json_each(json_array(json_array(CASE WHEN OLD."article_id" IS NOT NEW."article_id" THEN json_object('name','article_id','value',OLD."article_id") END,CASE WHEN OLD."brew_config_id" IS NOT NEW."brew_config_id" THEN json_object('name','brew_config_id','value',OLD."brew_config_id") END))) blocks JOIN json_each(blocks.value) entry WHERE entry.type='object'),(SELECT json_group_object(json_extract(entry.value,'$.name'),json_extract(entry.value,'$.value')) FROM json_each(json_array(json_array(CASE WHEN OLD."article_id" IS NOT NEW."article_id" THEN json_object('name','article_id','value',NEW."article_id") END,CASE WHEN OLD."brew_config_id" IS NOT NEW."brew_config_id" THEN json_object('name','brew_config_id','value',NEW."brew_config_id") END))) blocks JOIN json_each(blocks.value) entry WHERE entry.type='object'));  END;

CREATE TRIGGER IF NOT EXISTS "brew_persistent_action_article_brew_features_DELETE" AFTER DELETE ON main."article_brew_features" WHEN json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id') IS NOT NULL   BEGIN
          INSERT INTO agent_action_changes(action_id,table_name,key_json,before_json,after_json)
          VALUES(json_extract((SELECT value FROM settings WHERE key='brew_active_action'),'$.id'),'article_brew_features',json_object('article_id',OLD."article_id",'brew_config_id',OLD."brew_config_id"),json_object('article_id',OLD."article_id",'brew_config_id',OLD."brew_config_id"),NULL);  END;
