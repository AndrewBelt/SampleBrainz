#!/bin/bash
DB_USER="musicbrainz"
DB_NAME="musicbrainz_db"
CONTAINER_NAME="sample-brainz-postgres-1"

if [ -t 0 ]; then
	docker exec -it $CONTAINER_NAME psql -U $DB_USER -d $DB_NAME "$@"
else
	docker exec -i $CONTAINER_NAME psql -U $DB_USER -d $DB_NAME "$@"
fi
