-- ParadeDB pg_search for SampleBrainz
-- This script creates the search_recordings materialized view and BM25 index
-- for full-text search with fuzzy matching via ngrams.
--
-- IMPORTANT: JIT must be disabled at connection time to avoid 27s+ query times.
-- Add this to your connection pool: SET jit = off
-- The issue is that paradedb.score() with custom ORDER BY triggers per-row
-- ExecBuildProjectionInfo calls when JIT is enabled, causing extreme slowdown.
--
-- Query pattern for search:
--   WITH bm25 AS (
--       SELECT id, recording_name, artist_name, listens, paradedb.score(id) as score
--       FROM search_recordings
--       WHERE id @@@ paradedb.parse(
--           'recording_name:"' || $1 || '"^20 OR recording_name:(' || $1 || ') OR artist_name:(' || $1 || ') OR artist_aliases:(' || $1 || ') OR recording_ngram:(' || $1 || ') OR artist_ngram:(' || $1 || ') OR aliases_ngram:(' || $1 || ')'
--       )
--       ORDER BY paradedb.score(id) DESC
--       LIMIT 2000
--   )
--   SELECT *, score * power(listens + 2, 0.2) as final_score
--   FROM bm25
--   ORDER BY final_score DESC
--   LIMIT 30
--
-- The query uses:
-- - Phrase matching (recording_name:"...")^20 for exact title matches
-- - Term matching on recording_name, artist_name, artist_aliases
-- - 3-gram ngram matching for fuzzy/partial word matching
-- - Popularity boost: score * power(listens + 2, 0.2)

CREATE EXTENSION IF NOT EXISTS pg_search;

-- Performance settings for index creation
SET max_parallel_maintenance_workers = 0;
SET maintenance_work_mem = '4GB';

-- Build new view and index while old one stays live
DROP INDEX IF EXISTS search_recordings_new_bm25;
DROP MATERIALIZED VIEW IF EXISTS search_recordings_new CASCADE;

CREATE MATERIALIZED VIEW search_recordings_new AS
SELECT
	r.gid AS id,
	r.name AS recording_name,
	ac.name AS artist_name,
	COALESCE(aliases.names, '') AS artist_aliases,
	COALESCE(rl.listens, 0) AS listens
FROM musicbrainz.recording r
JOIN musicbrainz.artist_credit ac ON ac.id = r.artist_credit
LEFT JOIN recording_listens rl ON rl.recording_mbid = r.gid
LEFT JOIN LATERAL (
	SELECT string_agg(DISTINCT aa.name, ' ') AS names
	FROM musicbrainz.artist_credit_name acn
	JOIN musicbrainz.artist_alias aa ON aa.artist = acn.artist
	WHERE acn.artist_credit = r.artist_credit
) aliases ON true;

-- Unique index for lookups
CREATE UNIQUE INDEX search_recordings_new_id_idx ON search_recordings_new (id);

-- BM25 index with ngram fields for fuzzy matching
-- ngram(3, 3) creates 3-character ngrams for partial word matching
CREATE INDEX search_recordings_new_bm25 ON search_recordings_new
USING bm25 (
	id,
	recording_name,
	artist_name,
	artist_aliases,
	(recording_name::pdb.ngram(3, 3, 'alias=recording_ngram')),
	(artist_name::pdb.ngram(3, 3, 'alias=artist_ngram')),
	(artist_aliases::pdb.ngram(3, 3, 'alias=aliases_ngram'))
)
WITH (key_field = 'id');

SELECT count(*) AS indexed_documents FROM search_recordings_new;

-- Atomic swap: replace old view with new one
BEGIN;
DROP MATERIALIZED VIEW IF EXISTS search_recordings CASCADE;
ALTER MATERIALIZED VIEW search_recordings_new RENAME TO search_recordings;
ALTER INDEX search_recordings_new_id_idx RENAME TO search_recordings_id_idx;
ALTER INDEX search_recordings_new_bm25 RENAME TO search_recordings_bm25;
COMMIT;

-- Verify the index is working
SELECT recording_name, artist_name, listens, paradedb.score(id) as score
FROM search_recordings
WHERE id @@@ paradedb.parse('recording_name:(test)')
ORDER BY paradedb.score(id) DESC
LIMIT 1;
