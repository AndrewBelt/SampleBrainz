#!/bin/bash
set -e
cd "$(dirname "$0")/.."

echo "Importing ListenBrainz listens..."
pv dumps/listenbrainz_listens.csv | ./scripts/psql.sh -c "
DROP TABLE IF EXISTS recording_listens_new;
CREATE TABLE recording_listens_new (
	recording_mbid UUID PRIMARY KEY,
	listens INTEGER NOT NULL
);

CREATE TEMP TABLE recording_listens_csv (
	recording_mbid UUID,
	listens INTEGER
);

COPY recording_listens_csv FROM STDIN WITH (FORMAT csv, HEADER true);

INSERT INTO recording_listens_new (recording_mbid, listens)
SELECT recording_mbid, SUM(listens) FROM recording_listens_csv
WHERE recording_mbid IS NOT NULL AND listens > 0
GROUP BY recording_mbid;
"

if [ -f "dumps/mlhdplus_listens.csv" ]; then
	echo "Importing MLHD+ listens..."
	pv dumps/mlhdplus_listens.csv | ./scripts/psql.sh -c "
CREATE TEMP TABLE recording_listens_csv (
	recording_mbid UUID,
	listens INTEGER
);

COPY recording_listens_csv FROM STDIN WITH (FORMAT csv, HEADER true);

INSERT INTO recording_listens_new (recording_mbid, listens)
SELECT recording_mbid, SUM(listens) FROM recording_listens_csv
WHERE recording_mbid IS NOT NULL AND listens > 0
GROUP BY recording_mbid
ON CONFLICT (recording_mbid) DO UPDATE SET
	listens = recording_listens_new.listens + EXCLUDED.listens;
"
fi

echo "Creating index..."
./scripts/psql.sh -c "CREATE INDEX idx_recording_listens_new ON recording_listens_new(listens DESC);"

echo "Verification..."
./scripts/psql.sh -c "SELECT COUNT(*) as total_recordings FROM recording_listens_new;"

echo "Swapping tables..."
./scripts/psql.sh -c "
BEGIN;
DROP TABLE IF EXISTS recording_listens;
ALTER TABLE recording_listens_new RENAME TO recording_listens;
ALTER INDEX idx_recording_listens_new RENAME TO idx_recording_listens;
COMMIT;
"

echo "Done."
