/**
 * MusicBrainz dump importer
 *
 * Reads directly from tar.bz2 files without extracting to disk.
 *
 * Usage: bun scripts/import_mbdump.ts dumps/mbdump.tar.bz2 dumps/mbdump-derived.tar.bz2
 */

import {Pool} from "pg"
import {createReadStream, readFileSync} from "fs"
import {extract, type Headers} from "tar-stream"
import unbzip2 from "unbzip2-stream"
import {from as copyFrom} from "pg-copy-streams"
import type {Readable} from "stream"

const TABLES = [
	"artist",
	"artist_alias",
	"artist_credit",
	"artist_credit_name",
	"release_group",
	"release",
	"recording",
	"link_type",
	"link",
	"l_recording_recording",
	"url",
	"l_recording_url",
	"l_artist_url",
	"medium",
	"track",
]

const DERIVED_TABLES = [
	"release_group_meta",
]

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

async function execSQL(sql: string): Promise<void> {
	await pool.query(sql)
}

async function importTable(table: string, stream: Readable, size: number): Promise<void> {
	process.stdout.write(`  ${table}: `)
	const startTime = Date.now()

	const isLinkTable = table.startsWith("l_")
	const nullChar = isLinkTable ? "" : "\\N"

	const client = await pool.connect()
	try {
		const copyStream = client.query(copyFrom(
			`COPY musicbrainz_new.${table} FROM STDIN WITH (FORMAT text, NULL '${nullChar}')`
		))

		let totalBytes = 0

		await new Promise<void>((resolve, reject) => {
			stream.on("data", (chunk: Buffer) => {
				totalBytes += chunk.length
				copyStream.write(chunk)
			})

			stream.on("end", () => {
				copyStream.end((err: Error | null) => {
					if (err) reject(err)
					else resolve()
				})
			})

			stream.on("error", reject)
			copyStream.on("error", reject)
		})

		const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
		const mb = (totalBytes / 1024 / 1024).toFixed(1)
		console.log(`${mb} MB in ${elapsed}s`)
	} finally {
		client.release()
	}
}

async function importTar(tarPath: string, tables: string[]): Promise<void> {
	const tableSet = new Set(tables)
	const imported = new Set<string>()

	console.log(`Reading ${tarPath}...`)

	return new Promise((resolve, reject) => {
		const extractor = extract()

		extractor.on("entry", async (header: Headers, stream: Readable, next: () => void) => {
			// Get table name from path (e.g., "mbdump/artist" -> "artist")
			const tableName = header.name.split("/").pop() || ""

			if (tableSet.has(tableName) && !imported.has(tableName)) {
				imported.add(tableName)
				try {
					await importTable(tableName, stream, header.size || 0)
				} catch (err) {
					reject(err)
					return
				}
			} else {
				// Drain the stream
				stream.resume()
			}

			next()
		})

		extractor.on("finish", () => {
			// Check for missing tables
			for (const table of tables) {
				if (!imported.has(table)) {
					console.log(`  ${table}: not found in archive`)
				}
			}
			resolve()
		})

		extractor.on("error", reject)

		createReadStream(tarPath)
			.pipe(unbzip2())
			.pipe(extractor)
	})
}

async function main() {
	const args = process.argv.slice(2)

	if (args.length < 2) {
		console.log("Usage: bun scripts/import_mbdump.ts <mbdump.tar.bz2> <mbdump-derived.tar.bz2>")
		process.exit(1)
	}

	const [mbdumpPath, derivedPath] = args

	console.log("Creating extensions and staging schema...")
	await execSQL(`
		CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
		CREATE EXTENSION IF NOT EXISTS pg_trgm;
		DROP SCHEMA IF EXISTS musicbrainz_new CASCADE;
		CREATE SCHEMA musicbrainz_new;
	`)

	console.log("Creating tables...")
	const schemaSql = readFileSync("scripts/schema_tables.sql", "utf-8")
	await execSQL(`SET search_path TO musicbrainz_new; ${schemaSql}`)

	console.log("\nImporting from mbdump...")
	await importTar(mbdumpPath, TABLES)

	console.log("\nImporting from mbdump-derived...")
	await importTar(derivedPath, DERIVED_TABLES)

	console.log("\nCreating indexes...")
	const indexSql = readFileSync("scripts/schema_indexes.sql", "utf-8")
	await execSQL(`SET search_path TO musicbrainz_new; ${indexSql}`)

	console.log("\nSwapping schemas...")
	await execSQL("DROP SCHEMA IF EXISTS musicbrainz_old CASCADE")
	try {
		await execSQL("ALTER SCHEMA musicbrainz RENAME TO musicbrainz_old")
	} catch (e) {
		// Schema might not exist on first run
	}
	await execSQL("ALTER SCHEMA musicbrainz_new RENAME TO musicbrainz")

	console.log("\nVerification...")
	const result = await pool.query(`
		SELECT table_name, row_count FROM (
			SELECT 'artist' as table_name, COUNT(*) as row_count FROM musicbrainz.artist
			UNION ALL SELECT 'recording', COUNT(*) FROM musicbrainz.recording
			UNION ALL SELECT 'release', COUNT(*) FROM musicbrainz.release
			UNION ALL SELECT 'l_recording_recording', COUNT(*) FROM musicbrainz.l_recording_recording
			UNION ALL SELECT 'l_recording_url', COUNT(*) FROM musicbrainz.l_recording_url
			UNION ALL SELECT 'l_artist_url', COUNT(*) FROM musicbrainz.l_artist_url
		) t ORDER BY table_name
	`)
	console.table(result.rows)

	console.log("Cleanup...")
	await execSQL("DROP SCHEMA IF EXISTS musicbrainz_old CASCADE")

	await pool.end()
	console.log("Done.")
}

main().catch(err => {
	console.error(err)
	process.exit(1)
})
