-- Migration 005: per-award lock for FTC events
-- Admins can lock an award group to prevent judges from reordering nominations.
CREATE TABLE IF NOT EXISTS AwardLocks (
  awardName      VARCHAR(100) NOT NULL,
  Events_idEvent VARCHAR(36)  NOT NULL,
  PRIMARY KEY (awardName, Events_idEvent),
  FOREIGN KEY (Events_idEvent) REFERENCES events(idEvent) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;
