-- Migration 006: Award placement (1st/2nd/3rd) + FTC Leadership nominees
-- Run once per environment

ALTER TABLE Awards
  ADD COLUMN placement TINYINT NULL DEFAULT NULL COMMENT '1=1st, 2=2nd, 3=3rd place';

CREATE TABLE IF NOT EXISTS FTCLeadershipNominees (
  idNominee      VARCHAR(36)  NOT NULL,
  studentName    VARCHAR(100) NOT NULL,
  teamNumber     VARCHAR(20)  NOT NULL,
  teamName       VARCHAR(100) DEFAULT NULL,
  status         ENUM('nominee','semifinalist','finalist','winner') NOT NULL DEFAULT 'nominee',
  Events_idEvent VARCHAR(36)  NOT NULL,
  PRIMARY KEY (idNominee),
  FOREIGN KEY (Events_idEvent) REFERENCES Events(idEvent) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;
