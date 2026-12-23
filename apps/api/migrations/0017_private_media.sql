-- Carpeta privada: los elementos marcados salen de todos los listados salvo el suyo.
ALTER TABLE `media` ADD COLUMN `is_private` integer DEFAULT 0 NOT NULL;

CREATE INDEX IF NOT EXISTS `idx_media_private`
  ON `media` (`user_id`, `taken_at`, `id`)
  WHERE `is_private` = 1;
