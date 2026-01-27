/**
 * Warm the YouTube cache for popular recordings
 *
 * Usage: bun run scripts/warm_youtube_cache.ts
 */

import { Pool } from "pg"

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "samplebrainz",
	user: process.env.POSTGRES_USER || "samplebrainz",
	password: process.env.POSTGRES_PASSWORD || "samplebrainz",
})

async function searchYouTubeMusic(artist: string, title: string): Promise<string | null> {
	const res = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
			'Origin': 'https://music.youtube.com',
		},
		body: JSON.stringify({
			context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20240101.01.00' } },
			query: `${artist} ${title}`,
		}),
	})

	if (!res.ok) {
		throw new Error(`YouTube Music returned ${res.status} ${res.statusText}`)
	}

	const json = await res.text()
	const match = json.match(/"videoId":"([A-Za-z0-9_-]{11})"/)
	return match?.[1] || null
}

async function main() {
	const countResult = await pool.query(`
		SELECT COUNT(*) FROM recording_listens rl
		WHERE NOT EXISTS (SELECT 1 FROM recording_youtube_cache yc WHERE yc.recording_mbid = rl.recording_mbid)
	`)
	const total = parseInt(countResult.rows[0].count)
	console.log(`${total} uncached recordings`)

	const client = await pool.connect()
	let cached = 0
	let notFound = 0
	let processed = 0

	try {
		await client.query('BEGIN')
		await client.query(`
			DECLARE recording_cursor CURSOR WITH HOLD FOR
			SELECT recording_mbid, listens FROM recording_listens rl
			WHERE NOT EXISTS (SELECT 1 FROM recording_youtube_cache yc WHERE yc.recording_mbid = rl.recording_mbid)
			ORDER BY listens DESC
		`)
		await client.query('COMMIT')

		while (true) {
			const result = await client.query('FETCH 1 FROM recording_cursor')
			if (result.rows.length === 0) break

			const { recording_mbid: mbid, listens } = result.rows[0]
			processed++

			// Look up title and artist
			const infoResult = await client.query(`
				SELECT r.name as title, ac.name as artist
				FROM mb.recording r
				JOIN mb.artist_credit ac ON ac.id = r.artist_credit
				WHERE r.gid = $1
			`, [mbid])
			if (infoResult.rows.length === 0) continue

			const { title, artist } = infoResult.rows[0]

			let videoId: string | null = null
			while (true) {
				try {
					videoId = await searchYouTubeMusic(artist, title)
					break
				} catch (err) {
					console.log(`Rate limited, waiting 10 minutes...`)
					await new Promise(resolve => setTimeout(resolve, 10 * 60 * 1000))
				}
			}

			// Cache the result (even if null)
			await client.query(
				`INSERT INTO recording_youtube_cache (recording_mbid, video_id) VALUES ($1, $2)
				 ON CONFLICT (recording_mbid) DO UPDATE SET video_id = $2`,
				[mbid, videoId]
			)

			if (videoId) {
				cached++
				console.log(`[${processed}/${total}] ${artist} - ${title} (${listens} listens) -> ${videoId}`)
			} else {
				notFound++
				console.log(`[${processed}/${total}] ${artist} - ${title} (${listens} listens) -> not found`)
			}

			await new Promise(resolve => setTimeout(resolve, 1000))
		}

		await client.query('CLOSE recording_cursor')
	} finally {
		client.release()
	}

	console.log(`\nDone. Cached: ${cached}, Not found: ${notFound}`)
	await pool.end()
}

main().catch(err => {
	console.error(err)
	process.exit(1)
})
