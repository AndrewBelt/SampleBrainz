/**
 * Unified import script for SampleBrainz
 *
 * Usage:
 *   bun scripts/import.ts              Show status
 *   bun scripts/import.ts all          Run all available imports
 *   bun scripts/import.ts mb           Import MusicBrainz tables
 *   bun scripts/import.ts mb-derived   Import MusicBrainz derived tables
 *   bun scripts/import.ts listens      Import listen counts
 *   bun scripts/import.ts canonical    Import canonical recordings
 *   bun scripts/import.ts search       Build Manticore search index
 *   bun scripts/import.ts mb listens   Multiple steps
 */

import { Pool } from "pg"
import * as pgCopyStreams from "pg-copy-streams"
import { Glob } from "bun"
import { createReadStream, readFileSync, statSync } from "fs"
import { extract } from "tar-stream"
import unbzip2 from "unbzip2-stream"
import { DecompressStream as ZstdDecompress } from "zstd-napi"
import { pipeline } from "stream/promises"
import type { Readable } from "stream"

// --- Config ---

const DUMPS_DIR = "dumps"
const MANTICORE_URL = process.env.MANTICORE_URL || "http://localhost:9308"

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "samplebrainz",
	user: process.env.POSTGRES_USER || "samplebrainz",
	password: process.env.POSTGRES_PASSWORD || "samplebrainz",
	max: 1, // Only need one connection for sequential import operations
})

// Configure import connections for bulk loading (high maintenance_work_mem)
pool.on("connect", (client) => {
	client.query("SET maintenance_work_mem = '512MB'")
})

// --- Helpers ---

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
	return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function formatDate(date: Date): string {
	return date.toISOString().split("T")[0]
}

function readSQL(path: string): string {
	return readFileSync(path, "utf-8").replace(/^\\.*$/gm, "")
}

function findDumpFile(pattern: string): { path: string; size: number; mtime: Date } {
	const glob = new Glob(pattern)
	for (const path of glob.scanSync(DUMPS_DIR)) {
		const fullPath = `${DUMPS_DIR}/${path}`
		const stats = statSync(fullPath)
		return { path: fullPath, size: stats.size, mtime: stats.mtime }
	}
	throw new Error(`${pattern} not found in ${DUMPS_DIR}/`)
}


// --- Status ---

async function showStatus() {
	console.log("Dumps:")

	const dumps = [
		{ name: "mbdump.tar.bz2", pattern: "mbdump.tar.bz2" },
		{ name: "mbdump-derived.tar.bz2", pattern: "mbdump-derived.tar.bz2" },
		{ name: "listenbrainz_listens.csv", pattern: "listenbrainz_listens.csv" },
		{ name: "musicbrainz-canonical-dump", pattern: "musicbrainz-canonical-dump*.tar.zst" },
	]

	for (const dump of dumps) {
		try {
			const file = findDumpFile(dump.pattern)
			console.log(`  ✓ ${dump.name.padEnd(30)} ${formatBytes(file.size).padStart(8)}   ${formatDate(file.mtime)}`)
		} catch {
			console.log(`  ✗ ${dump.name.padEnd(30)} missing`)
		}
	}

	console.log("\nDatabase:")

	const tables = [
		{ name: "mb.recording", query: "SELECT COUNT(*) FROM mb.recording" },
		{ name: "mb.artist", query: "SELECT COUNT(*) FROM mb.artist" },
		{ name: "mb.l_recording_recording", query: "SELECT COUNT(*) FROM mb.l_recording_recording" },
		{ name: "recording_listens", query: "SELECT COUNT(*) FROM recording_listens" },
		{ name: "canonical_recording", query: "SELECT COUNT(*) FROM canonical_recording" },
	]

	for (const table of tables) {
		try {
			const result = await pool.query(table.query)
			const count = parseInt(result.rows[0].count)
			console.log(`  ${table.name.padEnd(35)} ${count.toLocaleString().padStart(12)} rows`)
		} catch {
			console.log(`  ${table.name.padEnd(35)} ${"missing".padStart(12)}`)
		}
	}

	// Check Manticore
	console.log("\nSearch:")
	try {
		const res = await fetch(`${MANTICORE_URL}/sql?mode=raw`, {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: "SELECT COUNT(*) FROM recordings",
		})
		if (res.ok) {
			const data = await res.json()
			const count = data[0]?.data?.[0]?.["count(*)"] || 0
			console.log(`  manticore.recordings            ${count.toLocaleString().padStart(12)} docs`)
		} else {
			console.log(`  manticore.recordings                      error`)
		}
	} catch {
		console.log(`  manticore.recordings               not running`)
	}

	console.log("\nSteps:")
	const tryFind = (pattern: string) => { try { findDumpFile(pattern); return true } catch { return false } }
	const mbReady = tryFind("mbdump.tar.bz2")
	const mbDerivedReady = tryFind("mbdump-derived.tar.bz2")
	const listensReady = tryFind("listenbrainz_listens.csv")
	const canonicalReady = tryFind("musicbrainz-canonical-dump*.tar.zst")

	console.log(`  mb         MusicBrainz tables      ${mbReady ? "ready" : "missing files"}`)
	console.log(`  mb-derived MusicBrainz derived     ${mbDerivedReady ? "ready" : "missing files"}`)
	console.log(`  listens    Listen counts           ${listensReady ? "ready" : "missing files"}`)
	console.log(`  canonical  Canonical recordings    ${canonicalReady ? "ready" : "missing files"}`)
	console.log(`  search     Manticore index         ready`)

	console.log("\nUsage: bun scripts/import.ts [all|mb|mb-derived|listens|canonical|search...]")
}

// --- MusicBrainz Import ---

const MB_TABLES = [
	"artist", "artist_alias", "artist_credit", "artist_credit_name",
	"release_group", "release", "recording", "link_type", "link",
	"l_recording_recording", "url", "l_recording_url", "l_artist_url",
	"medium", "track",
]

const MB_DERIVED_TABLES = ["release_group_meta"]

async function forEachTarEntry(
	input: Readable,
	onEntry: (name: string, stream: Readable) => Promise<void>
): Promise<void> {
	return new Promise((resolve, reject) => {
		const extractor = extract()

		extractor.on("entry", async (header, stream, next) => {
			const name = header.name.split("/").pop() || ""
			await onEntry(name, stream).catch(reject)
			next()
		})

		extractor.on("finish", resolve)
		extractor.on("error", reject)

		input.pipe(extractor)
	})
}

async function importMb() {
	const mbdump = findDumpFile("mbdump.tar.bz2")

	console.log("Creating staging schema...")
	await pool.query(`
		CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
		DROP SCHEMA IF EXISTS mb_new CASCADE;
		CREATE SCHEMA mb_new;
	`)

	console.log("Creating tables...")
	await pool.query(`SET search_path TO mb_new; ${readSQL("scripts/schema_tables.sql")}`)

	const client = await pool.connect()
	const imported = new Set<string>()
	const tables = new Set(MB_TABLES)

	const importTable = async (name: string, stream: Readable) => {
		if (tables.has(name) && !imported.has(name)) {
			imported.add(name)
			const nullChar = name.startsWith("l_") ? "" : "\\N"
			console.log(`  mb_new.${name}`)
			await pipeline(stream, client.query(pgCopyStreams.from(`COPY mb_new.${name} FROM STDIN WITH (FORMAT text, NULL '${nullChar}')`)))
		} else {
			stream.resume()
		}
	}

	console.log("\nImporting from mbdump...")
	await forEachTarEntry(createReadStream(mbdump.path).pipe(unbzip2()), importTable)
	client.release()

	console.log("\nCreating indexes...")
	await pool.query(`SET search_path TO mb_new; ${readSQL("scripts/schema_indexes.sql")}`)

	console.log("\nSwapping schemas...")
	await pool.query("DROP SCHEMA IF EXISTS mb_old CASCADE")
	const mbExists = await pool.query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'mb'`)
	if (mbExists.rows.length > 0) {
		await pool.query(`
			BEGIN;
			ALTER SCHEMA mb RENAME TO mb_old;
			ALTER SCHEMA mb_new RENAME TO mb;
			COMMIT;
		`)
	} else {
		await pool.query(`ALTER SCHEMA mb_new RENAME TO mb`)
	}

	console.log("\nVerification...")
	const result = await pool.query(`
		SELECT 'recording' as table_name, COUNT(*) as count FROM mb.recording
		UNION ALL SELECT 'artist', COUNT(*) FROM mb.artist
		UNION ALL SELECT 'l_recording_recording', COUNT(*) FROM mb.l_recording_recording
	`)
	for (const row of result.rows) {
		console.log(`  ${row.table_name}: ${parseInt(row.count).toLocaleString()} rows`)
	}

	console.log("\nCleanup...")
	await pool.query("DROP SCHEMA IF EXISTS mb_old CASCADE")
	await pool.query("SET search_path TO public")

	console.log("Done.")
}

async function importMbDerived() {
	const derived = findDumpFile("mbdump-derived.tar.bz2")

	console.log("Creating staging schema...")
	await pool.query(`
		DROP SCHEMA IF EXISTS mb_derived_new CASCADE;
		CREATE SCHEMA mb_derived_new;
	`)

	console.log("Creating tables...")
	await pool.query(`SET search_path TO mb_derived_new; ${readSQL("scripts/schema_tables.sql")}`)

	const client = await pool.connect()
	const imported = new Set<string>()
	const tables = new Set(MB_DERIVED_TABLES)

	const importTable = async (name: string, stream: Readable) => {
		if (tables.has(name) && !imported.has(name)) {
			imported.add(name)
			console.log(`  mb_derived_new.${name}`)
			await pipeline(stream, client.query(pgCopyStreams.from(`COPY mb_derived_new.${name} FROM STDIN WITH (FORMAT text, NULL '\\N')`)))
		} else {
			stream.resume()
		}
	}

	console.log("\nImporting from mbdump-derived...")
	await forEachTarEntry(createReadStream(derived.path).pipe(unbzip2()), importTable)
	client.release()

	console.log("\nCreating indexes...")
	await pool.query(`SET search_path TO mb_derived_new; ${readSQL("scripts/schema_indexes.sql")}`)

	console.log("\nSwapping schemas...")
	await pool.query("DROP SCHEMA IF EXISTS mb_derived_old CASCADE")
	const mbDerivedExists = await pool.query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'mb_derived'`)
	if (mbDerivedExists.rows.length > 0) {
		await pool.query(`
			BEGIN;
			ALTER SCHEMA mb_derived RENAME TO mb_derived_old;
			ALTER SCHEMA mb_derived_new RENAME TO mb_derived;
			COMMIT;
		`)
	} else {
		await pool.query(`ALTER SCHEMA mb_derived_new RENAME TO mb_derived`)
	}

	console.log("\nVerification...")
	const result = await pool.query(`SELECT COUNT(*) as count FROM mb_derived.release_group_meta`)
	console.log(`  release_group_meta: ${parseInt(result.rows[0].count).toLocaleString()} rows`)

	console.log("\nCleanup...")
	await pool.query("DROP SCHEMA IF EXISTS mb_derived_old CASCADE")
	await pool.query("SET search_path TO public")

	console.log("Done.")
}

// --- Listens Import ---

async function importListens() {
	const file = findDumpFile("listenbrainz_listens.csv")

	console.log("Importing listen counts...")

	await pool.query("DROP TABLE IF EXISTS recording_listens_new CASCADE")
	await pool.query(`
		CREATE TABLE recording_listens_new (
			recording_mbid UUID PRIMARY KEY,
			listens INTEGER NOT NULL
		)
	`)

	const client = await pool.connect()
	try {
		await client.query(`
			CREATE TEMP TABLE recording_listens_csv (
				recording_mbid UUID,
				listens INTEGER
			)
		`)
		await pipeline(createReadStream(file.path), client.query(pgCopyStreams.from("COPY recording_listens_csv FROM STDIN WITH (FORMAT csv, HEADER true)")))
		await client.query(`
			INSERT INTO recording_listens_new (recording_mbid, listens)
			SELECT recording_mbid, SUM(listens) FROM recording_listens_csv
			WHERE recording_mbid IS NOT NULL AND listens > 0
			GROUP BY recording_mbid
		`)

		// Check for optional MLHD+ listens
		let mlhd: { path: string } | null = null
		try { mlhd = findDumpFile("mlhdplus_listens.csv") } catch {}
		if (mlhd) {
			console.log("Importing MLHD+ listens...")
			await client.query("TRUNCATE recording_listens_csv")
			await pipeline(createReadStream(mlhd.path), client.query(pgCopyStreams.from("COPY recording_listens_csv FROM STDIN WITH (FORMAT csv, HEADER true)")))
			await client.query(`
				INSERT INTO recording_listens_new (recording_mbid, listens)
				SELECT recording_mbid, SUM(listens) FROM recording_listens_csv
				WHERE recording_mbid IS NOT NULL AND listens > 0
				GROUP BY recording_mbid
				ON CONFLICT (recording_mbid) DO UPDATE SET
					listens = recording_listens_new.listens + EXCLUDED.listens
			`)
		}
	} finally {
		client.release()
	}

	console.log("Creating index...")
	await pool.query("CREATE INDEX idx_recording_listens_new ON recording_listens_new(listens DESC)")

	console.log("Swapping tables...")
	const swapClient = await pool.connect()
	try {
		console.log("  DISCARD ALL...")
		await swapClient.query("DISCARD ALL")
		console.log("  DROP TABLE...")
		await swapClient.query("DROP TABLE IF EXISTS recording_listens CASCADE")
		console.log("  ALTER TABLE...")
		await swapClient.query("ALTER TABLE recording_listens_new RENAME TO recording_listens")
		console.log("  ALTER INDEX...")
		await swapClient.query("ALTER INDEX idx_recording_listens_new RENAME TO idx_recording_listens")
	} finally {
		swapClient.release()
	}

	const result = await pool.query("SELECT COUNT(*) FROM recording_listens")
	console.log(`Done. ${parseInt(result.rows[0].count).toLocaleString()} recordings with listens.`)
}

// --- Canonical Import ---

async function importCanonical() {
	const file = findDumpFile("musicbrainz-canonical-dump*.tar.zst")

	console.log("Importing canonical recordings...")

	await pool.query("DROP TABLE IF EXISTS canonical_recording_new CASCADE")
	await pool.query(`
		CREATE TABLE canonical_recording_new (
			recording_mbid UUID,
			release_mbid UUID
		)
	`)

	const client = await pool.connect()
	await client.query(`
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
		)
	`)

	await forEachTarEntry(
		createReadStream(file.path).pipe(new ZstdDecompress()),
		async (name, stream) => {
			if (name === "canonical_musicbrainz_data.csv") {
				console.log(`  ${name}`)
				await pipeline(stream, client.query(pgCopyStreams.from("COPY canonical_csv FROM STDIN WITH (FORMAT csv, HEADER true)")))
			} else {
				stream.resume()
			}
		}
	)

	console.log("  Inserting into final table...")
	await client.query(`
		INSERT INTO canonical_recording_new (recording_mbid, release_mbid)
		SELECT recording_mbid, release_mbid FROM canonical_csv WHERE recording_mbid IS NOT NULL
	`)
	client.release()

	console.log("Creating index...")
	await pool.query("CREATE INDEX idx_canonical_recording_new ON canonical_recording_new(recording_mbid)")

	console.log("Swapping tables...")
	await pool.query(`
		BEGIN;
		DROP TABLE IF EXISTS canonical_recording;
		ALTER TABLE canonical_recording_new RENAME TO canonical_recording;
		ALTER INDEX idx_canonical_recording_new RENAME TO idx_canonical_recording;
		COMMIT;
	`)

	const result = await pool.query("SELECT COUNT(*) FROM canonical_recording")
	console.log(`Done. ${parseInt(result.rows[0].count).toLocaleString()} canonical recordings.`)
}

// --- Search Import ---

async function manticoreQuery(sql: string): Promise<any> {
	const res = await fetch(`${MANTICORE_URL}/sql?mode=raw`, {
		method: "POST",
		headers: { "Content-Type": "text/plain" },
		body: sql,
	})
	if (!res.ok) {
		throw new Error(`Manticore error: ${res.status} ${await res.text()}`)
	}
	return res.json()
}

async function manticoreBulk(ndjson: string): Promise<void> {
	const res = await fetch(`${MANTICORE_URL}/bulk`, {
		method: "POST",
		headers: { "Content-Type": "application/x-ndjson" },
		body: ndjson,
	})
	if (!res.ok) {
		throw new Error(`Manticore bulk error: ${res.status} ${await res.text()}`)
	}
}

async function importSearch() {
	console.log("Creating Manticore recordings table...")

	await manticoreQuery("DROP TABLE IF EXISTS recordings")

	await manticoreQuery(`
		CREATE TABLE recordings (
			recording_name text,
			artist_name text,
			artist_aliases text,
			listens bigint,
			mbid string
		)
		min_prefix_len = '2'
		expand_keywords = '1'
		index_exact_words = '1'
	`)

	const countResult = await pool.query("SELECT COUNT(*) FROM mb.recording")
	const total = parseInt(countResult.rows[0].count)
	console.log(`Indexing ${total.toLocaleString()} recordings...`)

	const BATCH_SIZE = 10000
	const client = await pool.connect()
	let indexed = 0
	const startTime = Date.now()

	try {
		await client.query("BEGIN")
		await client.query(`
			DECLARE recordings_cursor CURSOR FOR
			SELECT
				r.gid AS mbid,
				r.name AS recording_name,
				ac.name AS artist_name,
				COALESCE(agg_aliases.names, '') AS artist_aliases,
				COALESCE(rl.listens, 0) AS listens
			FROM mb.recording r
			JOIN mb.artist_credit ac ON ac.id = r.artist_credit
			LEFT JOIN recording_listens rl ON rl.recording_mbid = r.gid
			LEFT JOIN (
				SELECT acn.artist_credit, string_agg(DISTINCT aa.name, ' ') AS names
				FROM mb.artist_credit_name acn
				JOIN mb.artist_alias aa ON aa.artist = acn.artist
				GROUP BY acn.artist_credit
			) agg_aliases ON agg_aliases.artist_credit = r.artist_credit
		`)

		while (true) {
			const result = await client.query(`FETCH ${BATCH_SIZE} FROM recordings_cursor`)
			if (result.rows.length === 0) break

			const lines = result.rows.map(row => JSON.stringify({
				insert: {
					table: "recordings",
					doc: {
						recording_name: row.recording_name || "",
						artist_name: row.artist_name || "",
						artist_aliases: row.artist_aliases || "",
						listens: row.listens || 0,
						mbid: row.mbid,
					}
				}
			}))

			await manticoreBulk(lines.join("\n") + "\n")
			indexed += result.rows.length

			const pct = (indexed / total * 100).toFixed(1)
			process.stdout.write(`\r  ${indexed.toLocaleString()} / ${total.toLocaleString()} (${pct}%)`)

			// Brief pause to reduce database contention
			await new Promise(resolve => setTimeout(resolve, 50))
		}

		await client.query("COMMIT")
	} finally {
		client.release()
	}

	const elapsed = (Date.now() - startTime) / 1000
	console.log(`\nDone. ${indexed.toLocaleString()} docs in ${elapsed.toFixed(1)}s (${(indexed / elapsed).toFixed(0)} docs/sec)`)
}

// --- Main ---

async function main() {
	// Ensure default search_path is public so unqualified tables go there
	await pool.query("ALTER DATABASE samplebrainz SET search_path = public")

	const args = process.argv.slice(2)

	const steps = args.includes("all") ? ["mb", "mb-derived", "listens", "canonical", "search"] : args

	if (steps.length === 0) {
		await showStatus()
	}
	for (const step of steps) {
		console.log(`\n=== ${step.toUpperCase()} ===\n`)

		switch (step) {
			case "mb":
				await importMb()
				break
			case "mb-derived":
				await importMbDerived()
				break
			case "listens":
				await importListens()
				break
			case "canonical":
				await importCanonical()
				break
			case "search":
				await importSearch()
				break
			default:
				throw new Error(`Unknown step: ${step}. Valid: mb, mb-derived, listens, canonical, search, all`)
		}
	}

	await pool.end()
}

main().catch(err => {
	console.error(err)
	process.exit(1)
})
