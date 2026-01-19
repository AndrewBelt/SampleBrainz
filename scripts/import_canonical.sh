#!/bin/bash
set -e
cd "$(dirname "$0")/.."

echo "Importing canonical dump..."
pv dumps/musicbrainz-canonical-dump-*.tar.zst | tar -xOf - --zstd --wildcards "*/canonical_musicbrainz_data.csv" | ./scripts/psql.sh -c "
CREATE TEMP TABLE canonical_csv (
	id INTEGER,
	artist_credit_id INTEGER,
	artist_mbids TEXT,
	artist_credit_name TEXT,
	release_mbid UUID,
	release_name TEXT,
	recording_mbid UUID,
	recording_name TEXT,
	combined_lookup TEXT,
	score INTEGER
);

COPY canonical_csv FROM STDIN WITH (FORMAT csv, HEADER true);

DROP TABLE IF EXISTS canonical_recording_new;
CREATE TABLE canonical_recording_new (
	recording_mbid UUID,
	release_mbid UUID
);

INSERT INTO canonical_recording_new (recording_mbid, release_mbid)
SELECT recording_mbid, release_mbid FROM canonical_csv WHERE recording_mbid IS NOT NULL;
"

echo "Creating index..."
./scripts/psql.sh -c "CREATE INDEX idx_canonical_recording_new ON canonical_recording_new(recording_mbid);"

echo "Verification..."
./scripts/psql.sh -c "SELECT COUNT(*) as total_recordings FROM canonical_recording_new;"

echo "Swapping tables..."
./scripts/psql.sh -c "
BEGIN;
DROP TABLE IF EXISTS canonical_recording;
ALTER TABLE canonical_recording_new RENAME TO canonical_recording;
ALTER INDEX idx_canonical_recording_new RENAME TO idx_canonical_recording;
COMMIT;
"

echo "Done."
