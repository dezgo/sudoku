-- Whether the device last opened Sudoku Crew inside the Google Play / App Store
-- app (the store wrapper) rather than as a home-screen web app or browser tab.
-- Both look "standalone", so the stats couldn't tell them apart (Nov 2026).
ALTER TABLE devices ADD COLUMN store_app INTEGER NOT NULL DEFAULT 0;
