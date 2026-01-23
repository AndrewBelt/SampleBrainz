\set ON_ERROR_STOP 1
BEGIN;

-- Performance Indexes (Run AFTER import)

CREATE INDEX idx_artist_gid ON artist (gid);
CREATE INDEX idx_recording_gid ON recording (gid);
CREATE INDEX idx_release_gid ON release (gid);
CREATE INDEX idx_release_group_gid ON release_group (gid);

CREATE INDEX idx_recording_artist_credit ON recording (artist_credit);
CREATE INDEX idx_release_release_group ON release (release_group);
CREATE INDEX idx_artist_credit_name_artist ON artist_credit_name (artist);
CREATE INDEX idx_artist_alias_artist ON artist_alias (artist);

CREATE INDEX idx_l_recording_recording_entity0 ON l_recording_recording (entity0);
CREATE INDEX idx_l_recording_recording_entity1 ON l_recording_recording (entity1);
CREATE INDEX idx_l_recording_recording_entity0_link ON l_recording_recording (entity0, link);
CREATE INDEX idx_l_recording_recording_entity1_link ON l_recording_recording (entity1, link);
CREATE INDEX idx_l_recording_recording_last_updated ON l_recording_recording (last_updated);
CREATE INDEX idx_link_link_type ON link (link_type);

CREATE INDEX idx_url_gid ON url (gid);
CREATE INDEX idx_l_recording_url_entity0 ON l_recording_url (entity0);
CREATE INDEX idx_l_recording_url_entity1 ON l_recording_url (entity1);

CREATE INDEX idx_l_artist_url_entity0 ON l_artist_url (entity0);
CREATE INDEX idx_l_artist_url_entity1 ON l_artist_url (entity1);

CREATE INDEX idx_medium_release ON medium (release);
CREATE INDEX idx_track_recording ON track (recording);
CREATE INDEX idx_track_medium ON track (medium);

COMMIT;
