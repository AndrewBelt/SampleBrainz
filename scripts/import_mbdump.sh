#!/bin/bash
set -e
cd "$(dirname "$0")/.."

MBDUMP_DIR="dumps/mbdump/mbdump"
MBDUMP_DERIVED_DIR="dumps/mbdump-derived/mbdump"

TABLES=(
	"artist"
	"artist_alias"
	"artist_credit"
	"artist_credit_name"
	"release_group"
	"release"
	"recording"
	"link_type"
	"link"
	"l_recording_recording"
	"url"
	"l_recording_url"
	"l_artist_url"
	"medium"
	"track"
)

DERIVED_TABLES=(
	"release_group_meta"
)

echo "Creating extensions and staging schema..."
./scripts/psql.sh <<'SQL'
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pg_trgm;
DROP SCHEMA IF EXISTS musicbrainz_new CASCADE;
CREATE SCHEMA musicbrainz_new;
SQL

echo "Creating tables..."
{ echo "SET search_path TO musicbrainz_new;"; cat "./scripts/schema_tables.sql"; } | ./scripts/psql.sh > /dev/null

echo "Importing data from mbdump..."
for TABLE in "${TABLES[@]}"; do
	echo "  $TABLE"
	if [[ "$TABLE" == l_* ]]; then
		NULL_CHAR=""
	else
		NULL_CHAR="\N"
	fi
	pv "$MBDUMP_DIR/$TABLE" | ./scripts/psql.sh -c "COPY musicbrainz_new.$TABLE FROM STDIN WITH (FORMAT text, NULL '$NULL_CHAR')"
done

echo "Importing data from mbdump-derived..."
for TABLE in "${DERIVED_TABLES[@]}"; do
	echo "  $TABLE"
	pv "$MBDUMP_DERIVED_DIR/$TABLE" | ./scripts/psql.sh -c "COPY musicbrainz_new.$TABLE FROM STDIN WITH (FORMAT text, NULL '\\N')"
done

echo "Creating indexes..."
{ echo "SET search_path TO musicbrainz_new;"; cat "./scripts/schema_indexes.sql"; } | ./scripts/psql.sh > /dev/null

echo "Swapping schemas..."
./scripts/psql.sh -c "DROP SCHEMA IF EXISTS musicbrainz_old CASCADE;"
./scripts/psql.sh -c "ALTER SCHEMA musicbrainz RENAME TO musicbrainz_old;" || true
./scripts/psql.sh -c "ALTER SCHEMA musicbrainz_new RENAME TO musicbrainz;"

echo "Verification..."
./scripts/psql.sh <<'SQL'
SELECT table_name, row_count FROM (
	SELECT 'artist' as table_name, COUNT(*) as row_count FROM musicbrainz.artist
	UNION ALL SELECT 'recording', COUNT(*) FROM musicbrainz.recording
	UNION ALL SELECT 'release', COUNT(*) FROM musicbrainz.release
	UNION ALL SELECT 'l_recording_recording', COUNT(*) FROM musicbrainz.l_recording_recording
	UNION ALL SELECT 'l_recording_url', COUNT(*) FROM musicbrainz.l_recording_url
	UNION ALL SELECT 'l_artist_url', COUNT(*) FROM musicbrainz.l_artist_url
	UNION ALL SELECT 'medium', COUNT(*) FROM musicbrainz.medium
	UNION ALL SELECT 'track', COUNT(*) FROM musicbrainz.track
) t ORDER BY table_name;
SQL

echo "Cleanup..."
./scripts/psql.sh <<'SQL'
DROP SCHEMA IF EXISTS musicbrainz_old CASCADE;
SQL

echo "Done."
