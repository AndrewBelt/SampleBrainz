\set ON_ERROR_STOP 1
BEGIN;

-- Core Entities

CREATE TABLE artist (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    name VARCHAR NOT NULL,
    sort_name VARCHAR NOT NULL,
    begin_date_year SMALLINT,
    begin_date_month SMALLINT,
    begin_date_day SMALLINT,
    end_date_year SMALLINT,
    end_date_month SMALLINT,
    end_date_day SMALLINT,
    type INTEGER,
    area INTEGER,
    gender INTEGER,
    comment VARCHAR(255) DEFAULT '',
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    ended BOOLEAN DEFAULT FALSE,
    begin_area INTEGER,
    end_area INTEGER
);

CREATE TABLE artist_alias (
    id SERIAL PRIMARY KEY,
    artist INTEGER NOT NULL,
    name VARCHAR NOT NULL,
    locale VARCHAR(20),
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    type INTEGER,
    sort_name VARCHAR NOT NULL,
    begin_date_year SMALLINT,
    begin_date_month SMALLINT,
    begin_date_day SMALLINT,
    end_date_year SMALLINT,
    end_date_month SMALLINT,
    end_date_day SMALLINT,
    primary_for_locale BOOLEAN DEFAULT FALSE,
    ended BOOLEAN DEFAULT FALSE
);

CREATE TABLE artist_credit (
    id SERIAL PRIMARY KEY,
    name VARCHAR NOT NULL,
    artist_count SMALLINT NOT NULL,
    ref_count INTEGER DEFAULT 0,
    created TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    edits_pending INTEGER DEFAULT 0,
    gid UUID
);

CREATE TABLE artist_credit_name (
    artist_credit INTEGER NOT NULL,
    position SMALLINT NOT NULL,
    artist INTEGER NOT NULL,
    name VARCHAR NOT NULL,
    join_phrase VARCHAR NOT NULL,
    PRIMARY KEY (artist_credit, position)
);

CREATE TABLE release_group (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    name VARCHAR NOT NULL,
    artist_credit INTEGER NOT NULL,
    type INTEGER,
    comment VARCHAR(255) DEFAULT '',
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE release_group_meta (
    id INTEGER PRIMARY KEY,
    release_count INTEGER DEFAULT 0,
    first_release_date_year SMALLINT,
    first_release_date_month SMALLINT,
    first_release_date_day SMALLINT,
    rating SMALLINT,
    rating_count INTEGER
);

CREATE TABLE release (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    name VARCHAR NOT NULL,
    artist_credit INTEGER NOT NULL,
    release_group INTEGER NOT NULL,
    status INTEGER,
    packaging INTEGER,
    language INTEGER,
    script INTEGER,
    barcode VARCHAR(255),
    comment VARCHAR(255) DEFAULT '',
    edits_pending INTEGER DEFAULT 0,
    quality SMALLINT DEFAULT -1,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE recording (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    name VARCHAR NOT NULL,
    artist_credit INTEGER NOT NULL,
    length INTEGER,
    comment VARCHAR(255) DEFAULT '',
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    video BOOLEAN DEFAULT FALSE
);

-- Relationships

CREATE TABLE link (
    id SERIAL PRIMARY KEY,
    link_type INTEGER NOT NULL,
    begin_date_year SMALLINT,
    begin_date_month SMALLINT,
    begin_date_day SMALLINT,
    end_date_year SMALLINT,
    end_date_month SMALLINT,
    end_date_day SMALLINT,
    attribute_count INTEGER DEFAULT 0,
    created TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    ended BOOLEAN DEFAULT FALSE
);

CREATE TABLE link_type (
    id SERIAL PRIMARY KEY,
    parent INTEGER,
    child_order INTEGER DEFAULT 0,
    gid UUID NOT NULL,
    entity_type0 VARCHAR(50) NOT NULL,
    entity_type1 VARCHAR(50) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    link_phrase VARCHAR(255) NOT NULL,
    reverse_link_phrase VARCHAR(255) NOT NULL,
    long_link_phrase VARCHAR(255) NOT NULL,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    is_deprecated BOOLEAN DEFAULT FALSE,
    has_dates BOOLEAN DEFAULT TRUE,
    entity0_cardinality SMALLINT DEFAULT 0,
    entity1_cardinality SMALLINT DEFAULT 0
);

CREATE TABLE l_recording_recording (
    id SERIAL PRIMARY KEY,
    link INTEGER NOT NULL,
    entity0 INTEGER NOT NULL,
    entity1 INTEGER NOT NULL,
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    link_order INTEGER DEFAULT 0,
    entity0_credit TEXT DEFAULT '',
    entity1_credit TEXT DEFAULT ''
);

CREATE TABLE url (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    url TEXT NOT NULL,
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE l_recording_url (
    id SERIAL PRIMARY KEY,
    link INTEGER NOT NULL,
    entity0 INTEGER NOT NULL,
    entity1 INTEGER NOT NULL,
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    link_order INTEGER DEFAULT 0,
    entity0_credit TEXT DEFAULT '',
    entity1_credit TEXT DEFAULT ''
);

CREATE TABLE l_artist_url (
    id SERIAL PRIMARY KEY,
    link INTEGER NOT NULL,
    entity0 INTEGER NOT NULL,
    entity1 INTEGER NOT NULL,
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    link_order INTEGER DEFAULT 0,
    entity0_credit TEXT DEFAULT '',
    entity1_credit TEXT DEFAULT ''
);

CREATE TABLE medium (
    id SERIAL PRIMARY KEY,
    release INTEGER NOT NULL,
    position INTEGER NOT NULL,
    format INTEGER,
    name VARCHAR DEFAULT '',
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    track_count INTEGER DEFAULT 0,
    gid UUID
);

CREATE TABLE track (
    id SERIAL PRIMARY KEY,
    gid UUID NOT NULL,
    medium INTEGER NOT NULL,
    recording INTEGER NOT NULL,
    position INTEGER NOT NULL,
    number VARCHAR NOT NULL,
    name VARCHAR NOT NULL,
    artist_credit INTEGER NOT NULL,
    length INTEGER,
    edits_pending INTEGER DEFAULT 0,
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    is_data_track BOOLEAN DEFAULT FALSE
);

COMMIT;
