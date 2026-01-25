/**
 * Warm the YouTube cache for popular recordings with sample relations
 *
 * Usage: bun run scripts/warm_youtube_cache.ts
 */

import { Pool } from "pg"

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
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
	console.log("Fetching popular recordings with sample relations...")

	// Get recordings from popular_samples, excluding already cached
	// Uses both sampler and sampled recordings from the materialized view
	const result = await pool.query(`
		WITH all_recordings AS (
			SELECT sampler_id as mbid, sampler_title as title, sampler_artist as artist FROM popular_samples
			UNION
			SELECT sampled_id as mbid, sampled_title as title, sampled_artist as artist FROM popular_samples
		)
		SELECT ar.mbid, ar.title, ar.artist, rl.listens
		FROM all_recordings ar
		JOIN recording_listens rl ON rl.recording_mbid = ar.mbid
		LEFT JOIN recording_youtube_cache yc ON yc.recording_mbid = ar.mbid
		WHERE yc.recording_mbid IS NULL
		ORDER BY rl.listens DESC
	`)

	console.log(`Found ${result.rows.length} uncached recordings`)

	let cached = 0
	let notFound = 0

	for (const row of result.rows) {
		const { mbid, title, artist, listens } = row

		const videoId = await searchYouTubeMusic(artist, title)

		// Cache the result (even if null)
		await pool.query(
			`INSERT INTO recording_youtube_cache (recording_mbid, video_id) VALUES ($1, $2)
			 ON CONFLICT (recording_mbid) DO UPDATE SET video_id = $2`,
			[mbid, videoId]
		)

		if (videoId) {
			cached++
			console.log(`[${cached}] ${artist} - ${title} (${listens} listens) -> ${videoId}`)
		} else {
			notFound++
			console.log(`[skip] ${artist} - ${title} (${listens} listens) -> not found`)
		}

		// Small delay to avoid rate limiting
		await new Promise(resolve => setTimeout(resolve, 100))
	}

	console.log(`\nDone. Cached: ${cached}, Not found: ${notFound}`)
	await pool.end()
}

main().catch(err => {
	console.error(err)
	process.exit(1)
})
