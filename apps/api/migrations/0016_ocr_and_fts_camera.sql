-- 1. Columnas de OCR sobre media (texto extraído y marca de tiempo de escaneo)
ALTER TABLE `media` ADD COLUMN `ocr_text` text;
ALTER TABLE `media` ADD COLUMN `ocr_processed_at` integer;

CREATE INDEX IF NOT EXISTS `idx_media_ocr_pending`
  ON `media` (`user_id`, `ocr_processed_at`)
  WHERE `deleted_at` IS NULL;

-- 2. Reconstruir media_fts para indexar también cámara, lente y texto OCR
DROP TRIGGER IF EXISTS `trg_media_fts_insert`;
DROP TRIGGER IF EXISTS `trg_media_fts_update`;
DROP TRIGGER IF EXISTS `trg_media_fts_delete`;
DROP TRIGGER IF EXISTS `trg_media_ai_tags_fts_sync`;
DROP TABLE IF EXISTS `media_fts`;

CREATE VIRTUAL TABLE `media_fts` USING fts5(
  media_id UNINDEXED,
  user_id UNINDEXED,
  caption,
  tags,
  city,
  country,
  location_name,
  ext,
  ai_tags,
  camera_make,
  camera_model,
  lens_model,
  ocr_text,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 3. Triggers de sincronización sobre media
CREATE TRIGGER `trg_media_fts_insert`
AFTER INSERT ON `media`
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO `media_fts` (
    media_id, user_id, caption, tags, city, country, location_name, ext, ai_tags,
    camera_make, camera_model, lens_model, ocr_text
  )
  VALUES (
    NEW.id,
    NEW.user_id,
    COALESCE(NEW.caption, ''),
    COALESCE(NEW.tags, ''),
    COALESCE(NEW.city, ''),
    COALESCE(NEW.country, ''),
    COALESCE(NEW.location_name, ''),
    COALESCE(NEW.ext, ''),
    COALESCE((SELECT GROUP_CONCAT(t.tag, ' ') FROM `media_ai_tags` t WHERE t.media_id = NEW.id), ''),
    COALESCE(NEW.camera_make, ''),
    COALESCE(NEW.camera_model, ''),
    COALESCE(NEW.lens_model, ''),
    COALESCE(NEW.ocr_text, '')
  );

  INSERT OR IGNORE INTO `media_tags` (media_id, user_id, tag)
  SELECT NEW.id, NEW.user_id, lower(trim(json_each.value))
  FROM json_each(NEW.tags)
  WHERE NEW.tags IS NOT NULL AND json_valid(NEW.tags) AND trim(json_each.value) != '';
END;

CREATE TRIGGER `trg_media_fts_update`
AFTER UPDATE ON `media`
BEGIN
  DELETE FROM `media_fts` WHERE media_id = OLD.id;
  INSERT INTO `media_fts` (
    media_id, user_id, caption, tags, city, country, location_name, ext, ai_tags,
    camera_make, camera_model, lens_model, ocr_text
  )
  SELECT
    NEW.id,
    NEW.user_id,
    COALESCE(NEW.caption, ''),
    COALESCE(NEW.tags, ''),
    COALESCE(NEW.city, ''),
    COALESCE(NEW.country, ''),
    COALESCE(NEW.location_name, ''),
    COALESCE(NEW.ext, ''),
    COALESCE((SELECT GROUP_CONCAT(t.tag, ' ') FROM `media_ai_tags` t WHERE t.media_id = NEW.id), ''),
    COALESCE(NEW.camera_make, ''),
    COALESCE(NEW.camera_model, ''),
    COALESCE(NEW.lens_model, ''),
    COALESCE(NEW.ocr_text, '')
  WHERE NEW.deleted_at IS NULL;

  DELETE FROM `media_tags` WHERE media_id = OLD.id;
  INSERT OR IGNORE INTO `media_tags` (media_id, user_id, tag)
  SELECT NEW.id, NEW.user_id, lower(trim(json_each.value))
  FROM json_each(NEW.tags)
  WHERE NEW.status = 'ready' AND NEW.deleted_at IS NULL AND NEW.tags IS NOT NULL AND json_valid(NEW.tags) AND trim(json_each.value) != '';
END;

CREATE TRIGGER `trg_media_fts_delete`
AFTER DELETE ON `media`
BEGIN
  DELETE FROM `media_fts` WHERE media_id = OLD.id;
  DELETE FROM `media_tags` WHERE media_id = OLD.id;
END;

-- 4. Trigger de sincronización sobre media_ai_tags
CREATE TRIGGER `trg_media_ai_tags_fts_sync`
AFTER INSERT ON `media_ai_tags`
BEGIN
  DELETE FROM `media_fts` WHERE media_id = NEW.media_id;
  INSERT INTO `media_fts` (
    media_id, user_id, caption, tags, city, country, location_name, ext, ai_tags,
    camera_make, camera_model, lens_model, ocr_text
  )
  SELECT
    m.id,
    m.user_id,
    COALESCE(m.caption, ''),
    COALESCE(m.tags, ''),
    COALESCE(m.city, ''),
    COALESCE(m.country, ''),
    COALESCE(m.location_name, ''),
    COALESCE(m.ext, ''),
    COALESCE((SELECT GROUP_CONCAT(t.tag, ' ') FROM `media_ai_tags` t WHERE t.media_id = m.id), ''),
    COALESCE(m.camera_make, ''),
    COALESCE(m.camera_model, ''),
    COALESCE(m.lens_model, ''),
    COALESCE(m.ocr_text, '')
  FROM `media` m
  WHERE m.id = NEW.media_id AND m.deleted_at IS NULL;
END;

-- 5. Repoblar índice con columnas nuevas
INSERT INTO `media_fts` (
  media_id, user_id, caption, tags, city, country, location_name, ext, ai_tags,
  camera_make, camera_model, lens_model, ocr_text
)
SELECT
  m.id,
  m.user_id,
  COALESCE(m.caption, ''),
  COALESCE(m.tags, ''),
  COALESCE(m.city, ''),
  COALESCE(m.country, ''),
  COALESCE(m.location_name, ''),
  COALESCE(m.ext, ''),
  COALESCE((SELECT GROUP_CONCAT(t.tag, ' ') FROM `media_ai_tags` t WHERE t.media_id = m.id), ''),
  COALESCE(m.camera_make, ''),
  COALESCE(m.camera_model, ''),
  COALESCE(m.lens_model, ''),
  COALESCE(m.ocr_text, '')
FROM `media` m
WHERE m.deleted_at IS NULL;
