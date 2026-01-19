-- ParadeDB pg_search for SampleBrainz

CREATE EXTENSION IF NOT EXISTS pg_search;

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

CREATE UNIQUE INDEX search_recordings_new_id_idx ON search_recordings_new (id);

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

-- Atomic swap
BEGIN;
DROP MATERIALIZED VIEW IF EXISTS search_recordings CASCADE;
ALTER MATERIALIZED VIEW search_recordings_new RENAME TO search_recordings;
ALTER INDEX search_recordings_new_id_idx RENAME TO search_recordings_id_idx;
ALTER INDEX search_recordings_new_bm25 RENAME TO search_recordings_bm25;
COMMIT;
