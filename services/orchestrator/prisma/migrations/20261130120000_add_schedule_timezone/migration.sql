-- The time zone a schedule's cron is read in. Schedules before this ran on UTC,
-- which is what they keep; a new one is created in the panel user's own zone,
-- so "04:00" stays 04:00 local across daylight saving time.
ALTER TABLE "ServerSchedule" ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'UTC';
