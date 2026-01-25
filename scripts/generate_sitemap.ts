/**
 * Generate sitemap for top 40k recordings with sampling relationships
 *
 * Usage: bun run scripts/generate_sitemap.ts
 */

import { Pool } from "pg"
import { writeFileSync, mkdirSync } from "fs"

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

async function main() {
	console.log("Fetching top 40k recordings with sampling relationships...")

	const result = await pool.query(`
		SELECT DISTINCT r.gid
		FROM musicbrainz.recording r
		JOIN musicbrainz.l_recording_recording lrr ON lrr.entity0 = r.id OR lrr.entity1 = r.id
		JOIN musicbrainz.link l ON l.id = lrr.link AND l.link_type IN (69, 231)
		JOIN recording_listens rl ON rl.recording_mbid = r.gid
		ORDER BY r.gid
		LIMIT 40000
	`)

	// Need to re-query with listens to sort properly
	const sortedResult = await pool.query(`
		WITH sample_recordings AS (
			SELECT DISTINCT r.gid, rl.listens
			FROM musicbrainz.recording r
			JOIN musicbrainz.l_recording_recording lrr ON lrr.entity0 = r.id OR lrr.entity1 = r.id
			JOIN musicbrainz.link l ON l.id = lrr.link AND l.link_type IN (69, 231)
			JOIN recording_listens rl ON rl.recording_mbid = r.gid
		)
		SELECT gid FROM sample_recordings
		ORDER BY listens DESC
		LIMIT 40000
	`)

	console.log(`Found ${sortedResult.rows.length} recordings`)

	const SITE_URL = "https://samplebrainz.com"

	let xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}/</loc></url>
`

	for (const row of sortedResult.rows) {
		xml += `  <url><loc>${SITE_URL}/recording/${row.gid}</loc></url>
`
	}

	xml += `</urlset>
`

	mkdirSync("build/public", { recursive: true })
	writeFileSync("build/public/sitemap.xml", xml)
	console.log(`Wrote sitemap with ${sortedResult.rows.length + 1} URLs to build/public/sitemap.xml`)

	await pool.end()
}

main().catch(err => {
	console.error(err)
	process.exit(1)
})
