/** Monotonic source classification; retained when a subscription is deleted. */
export const newsletterPrivacyPrefix = 'newsletter_privacy:feed:';
export const privateNewsletterSql = (
  alias: string,
) => `(${alias}.kind='newsletter' OR ${alias}.id IN (
  SELECT CAST(substr(key,${newsletterPrivacyPrefix.length + 1}) AS INTEGER) FROM settings WHERE key GLOB '${newsletterPrivacyPrefix}*'
) OR ${alias}.url IN (
  SELECT j.value FROM settings s,json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '{"urls":[]}' END,'$.urls') j
  WHERE s.key GLOB '${newsletterPrivacyPrefix}*' AND j.type='text'
))`;

/** Uses the source at commit time. Repeated classification preserves every known URL. */
export const markPrivateNewsletterSql = `INSERT INTO settings(key,value)
SELECT '${newsletterPrivacyPrefix}'||id,json_object('urls',json_array(url)) FROM feeds WHERE id=?
ON CONFLICT(key) DO UPDATE SET value=CASE
  WHEN json_valid(settings.value) AND json_type(settings.value,'$.urls')='array' THEN CASE
    WHEN EXISTS(SELECT 1 FROM json_each(settings.value,'$.urls') WHERE value=(SELECT url FROM feeds WHERE id=?)) THEN settings.value
    ELSE json_insert(settings.value,'$.urls[#]',(SELECT url FROM feeds WHERE id=?)) END
  ELSE json_extract('[]','invalid_newsletter_privacy_record') END`;
