/**
 * Manticore Search import script for SampleBrainz
 *
 * Creates the recordings table and populates it from PostgreSQL.
 *
 * Usage: bun run scripts/import_manticore.ts
 */

import { Pool } from "pg"

const MANTICORE_URL = process.env.MANTICORE_URL || "http://localhost:9308"
const BATCH_SIZE = 10000

const pgPool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

async function manticoreQuery(sql: string): Promise<any> {
	const res = await fetch(`${MANTICORE_URL}/sql?mode=raw`, {
		method: "POST",
		headers: { "Content-Type": "text/plain" },
		body: sql,
	})
	if (!res.ok) {
		const text = await res.text()
		throw new Error(`Manticore error: ${res.status} ${text}`)
	}
	return res.json()
}

async function manticoreBulk(ndjson: string): Promise<any> {
	const res = await fetch(`${MANTICORE_URL}/bulk`, {
		method: "POST",
		headers: { "Content-Type": "application/x-ndjson" },
		body: ndjson,
	})
	if (!res.ok) {
		const text = await res.text()
		throw new Error(`Manticore bulk error: ${res.status} ${text}`)
	}
	return res.json()
}

async function createTable() {
	console.log("Creating recordings table...")

	// Drop existing table if any
	try {
		await manticoreQuery("DROP TABLE IF EXISTS recordings")
	} catch (e) {
		// Ignore errors
	}

	// Create table with:
	// - Full-text fields for recording_name, artist_name, artist_aliases
	// - min_prefix_len=2: indexes prefixes of 2+ chars ("co" matches "cow")
	// - expand_keywords=1: auto-expands "co" to "co*" for prefix matching
	// - index_exact_words=1: exact matches rank higher than prefix matches
	// - No stopwords (every word matters in music search)
	// - No morphology/fuzzy (just prefix matching)
	// - Numeric attribute for listens (for popularity boost in ranking)
	// - String attribute for mbid (MusicBrainz ID)
	const createSQL = `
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
	`

	const result = await manticoreQuery(createSQL)
	console.log("Table created:", result)
}

async function getRecordingCount(): Promise<number> {
	const result = await pgPool.query(`
		SELECT COUNT(*) as count FROM search_recordings
	`)
	return parseInt(result.rows[0].count)
}

async function* fetchRecordings(batchSize: number) {
	const total = await getRecordingCount()
	console.log(`Total recordings to index: ${total.toLocaleString()}`)

	const client = await pgPool.connect()
	let fetched = 0

	try {
		// Use a server-side cursor within a transaction
		await client.query('BEGIN')
		await client.query(`
			DECLARE recordings_cursor CURSOR FOR
			SELECT
				id as mbid,
				recording_name,
				artist_name,
				artist_aliases,
				listens
			FROM search_recordings
			ORDER BY id
		`)

		while (true) {
			const result = await client.query(`FETCH ${batchSize} FROM recordings_cursor`)

			if (result.rows.length === 0) break

			yield result.rows
			fetched += result.rows.length
			console.log(`Fetched ${fetched.toLocaleString()} / ${total.toLocaleString()} (${(fetched / total * 100).toFixed(1)}%)`)
		}

		await client.query('COMMIT')
	} finally {
		client.release()
	}
}

async function populateTable() {
	console.log("\nPopulating recordings table...")
	const startTime = Date.now()
	let totalIndexed = 0

	for await (const batch of fetchRecordings(BATCH_SIZE)) {
		// Build NDJSON for bulk insert
		const lines: string[] = []
		for (const row of batch) {
			const doc = {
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
			}
			lines.push(JSON.stringify(doc))
		}

		if (lines.length > 0) {
			await manticoreBulk(lines.join("\n") + "\n")
			totalIndexed += lines.length
		}
	}

	const elapsed = (Date.now() - startTime) / 1000
	console.log(`\nIndexing complete!`)
	console.log(`Total indexed: ${totalIndexed.toLocaleString()} documents`)
	console.log(`Time: ${elapsed.toFixed(1)}s (${(totalIndexed / elapsed).toFixed(0)} docs/sec)`)
}

async function testSearch() {
	console.log("\nTesting search...")

	// Test realistic queries
	const tests = [
		"black cow",
		"herbie rockit",
		"daft punk lucky",
		"jackson billie",
		"nirvana smell",
		"beatles hey jude",
		"thriller",
	]

	for (const q of tests) {
		const escaped = q.replace(/'/g, "\\'")
		const result = await manticoreQuery(
			`SELECT recording_name, artist_name, listens, weight()*ln(listens+2) as score FROM recordings WHERE MATCH('${escaped}') ORDER BY score DESC LIMIT 3 OPTION ranker=bm25`
		)
		console.log(`\n"${q}":`)
		if (result[0]?.data) {
			for (const row of result[0].data) {
				console.log(`  ${row.recording_name} - ${row.artist_name} (${row.listens} listens)`)
			}
		}
	}
}

async function main() {
	try {
		await createTable()
		await populateTable()
		await testSearch()
	} catch (err) {
		console.error("Error:", err)
		process.exit(1)
	} finally {
		await pgPool.end()
	}
}

main()
