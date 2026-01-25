import {Hono} from "hono"
import {serveStatic} from "hono/bun"
import pug from "pug"
import {Pool} from "pg"
import {mkdir, stat} from "fs/promises"
import {join} from "path"

// --- Config ---
const PORT = parseInt(process.env.PORT || "3000")
const SITE_URL = "https://samplebrainz.com"
const FANART_API_KEY = process.env.FANART_API_KEY || ""
const MANTICORE_URL = process.env.MANTICORE_URL || "http://localhost:9308"
const MIN_LISTEN_COUNT = 1000
const COVER_CACHE_DIR = "cache/covers"
const COVER_CACHE_MAX_AGE = 30 * 24 * 60 * 60 // 30 days in seconds

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

// Configure each new connection
pool.on("connect", (client) => {
	client.query("SET jit = off")
})

// Startup initialization
let cachedRelationCount = 0
async function init() {
	// Create cache tables if they don't exist
	await pool.query(`
		CREATE TABLE IF NOT EXISTS recording_youtube_cache (
			recording_mbid UUID PRIMARY KEY,
			video_id VARCHAR(11)
		)
	`)

	// Create and refresh materialized view for homepage sample pairs
	await pool.query(`
		CREATE MATERIALIZED VIEW IF NOT EXISTS popular_samples AS
		SELECT
			r1.gid as sampler_id, r1.name as sampler_title, ac1.name as sampler_artist,
			rg1.gid as sampler_release_group_mbid, rgm1.first_release_date_year as sampler_year,
			r2.gid as sampled_id, r2.name as sampled_title, ac2.name as sampled_artist,
			rg2.gid as sampled_release_group_mbid, rgm2.first_release_date_year as sampled_year
		FROM musicbrainz.l_recording_recording lrr
		JOIN musicbrainz.link l ON l.id = lrr.link AND l.link_type IN (69, 231)
		JOIN musicbrainz.recording r1 ON r1.id = lrr.entity0
		JOIN musicbrainz.recording r2 ON r2.id = lrr.entity1
		JOIN musicbrainz.artist_credit ac1 ON ac1.id = r1.artist_credit
		JOIN musicbrainz.artist_credit ac2 ON ac2.id = r2.artist_credit
		JOIN recording_listens rl1 ON rl1.recording_mbid = r1.gid AND rl1.listens >= ${MIN_LISTEN_COUNT}
		JOIN canonical_recording c1 ON c1.recording_mbid = r1.gid
		JOIN canonical_recording c2 ON c2.recording_mbid = r2.gid
		LEFT JOIN musicbrainz.release rel1 ON rel1.gid = c1.release_mbid
		LEFT JOIN musicbrainz.release_group rg1 ON rg1.id = rel1.release_group
		LEFT JOIN musicbrainz.release_group_meta rgm1 ON rgm1.id = rg1.id
		LEFT JOIN musicbrainz.release rel2 ON rel2.gid = c2.release_mbid
		LEFT JOIN musicbrainz.release_group rg2 ON rg2.id = rel2.release_group
		LEFT JOIN musicbrainz.release_group_meta rgm2 ON rgm2.id = rg2.id
	`)
	await pool.query(`REFRESH MATERIALIZED VIEW popular_samples`)

	// Load relation count
	const result = await pool.query(`
		SELECT COUNT(*) as count
		FROM musicbrainz.l_recording_recording lrr
		JOIN musicbrainz.link l ON l.id = lrr.link
		WHERE l.link_type IN (231, 232, 227, 230, 1239, 226, 1238)
	`)
	cachedRelationCount = parseInt(result.rows[0].count)
}
init()

// --- Helpers ---
function render(template: string, locals: Record<string, unknown> = {}): string {
	return pug.renderFile(`src/views/${template}.pug`, { ...locals, cache: true })
}

// Service definitions: id -> display name
const SERVICES: Record<string, string> = {
	musicbrainz: 'MusicBrainz',
	listenbrainz: 'ListenBrainz',
	wikipedia: 'Wikipedia',
	youtube: 'YouTube',
	spotify: 'Spotify',
	applemusic: 'Apple Music',
	tidal: 'Tidal',
	deezer: 'Deezer',
	soundcloud: 'SoundCloud',
	amazonmusic: 'Amazon Music',
	bandcamp: 'Bandcamp',
	audiomack: 'Audiomack',
	beatport: 'Beatport',
	qobuz: 'Qobuz',
	discogs: 'Discogs',
	ebay: 'eBay',
	amazon: 'Amazon',
	genius: 'Genius',
	lastfm: 'Last.fm',
	allmusic: 'AllMusic',
}

// Map URL domains to service IDs
const DOMAIN_TO_SERVICE: Record<string, string> = {
	'youtube.com': 'youtube',
	'youtu.be': 'youtube',
	'music.youtube.com': 'youtube',
	'spotify.com': 'spotify',
	'music.apple.com': 'applemusic',
	'tidal.com': 'tidal',
	'deezer.com': 'deezer',
	'soundcloud.com': 'soundcloud',
	'music.amazon.com': 'amazonmusic',
	'bandcamp.com': 'bandcamp',
	'audiomack.com': 'audiomack',
	'beatport.com': 'beatport',
	'qobuz.com': 'qobuz',
	'discogs.com': 'discogs',
	'ebay.com': 'ebay',
	'amazon.com': 'amazon',
	'genius.com': 'genius',
	'last.fm': 'lastfm',
	'allmusic.com': 'allmusic',
}

function getServiceId(url: string): string | null {
	try {
		const hostname = new URL(url).hostname
		for (const [domain, id] of Object.entries(DOMAIN_TO_SERVICE)) {
			if (hostname === domain || hostname.endsWith('.' + domain)) return id
		}
	} catch {}
	return null
}

type ServiceLink = { id: string, name: string, url: string }

const link = (id: string, url: string): ServiceLink => ({
	id,
	name: SERVICES[id] || id,
	url,
})

function mapUrlsByService(rows: { url: string }[]): Map<string, string> {
	const map = new Map<string, string>()
	for (const row of rows) {
		const id = getServiceId(row.url)
		if (id && !map.has(id)) map.set(id, row.url)
	}
	return map
}

// Search YouTube Music and return the first video ID (cached in database)
async function searchYouTubeMusic(recordingMbid: string, artist: string, title: string): Promise<string | null> {
	// Check cache
	const cacheResult = await pool.query(
		`SELECT video_id FROM recording_youtube_cache WHERE recording_mbid = $1`,
		[recordingMbid]
	)
	if (cacheResult.rows.length > 0) {
		return cacheResult.rows[0].video_id || null
	}

	// Search YouTube Music via internal API
	try {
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
			signal: AbortSignal.timeout(5000),
		})
		if (!res.ok) return null

		const json = await res.text()
		// Extract first videoId from response
		const match = json.match(/"videoId":"([A-Za-z0-9_-]{11})"/)
		const videoId = match?.[1] || null

		// Cache result (even if null, to avoid repeated lookups)
		pool.query(
			`INSERT INTO recording_youtube_cache (recording_mbid, video_id) VALUES ($1, $2)
			 ON CONFLICT (recording_mbid) DO UPDATE SET video_id = $2`,
			[recordingMbid, videoId]
		)

		return videoId
	} catch {
		return null
	}
}

function generateSearchLinks(artist: string, title: string): ServiceLink[] {
	const q = encodeURIComponent(`${artist} ${title}`)
	return [
		// Listen
		link('youtube', `https://www.youtube.com/results?search_query=${q}`),
		link('spotify', `https://open.spotify.com/search/${q}`),
		link('applemusic', `https://music.apple.com/search?term=${q}`),
		link('tidal', `https://listen.tidal.com/search?q=${q}`),
		link('amazonmusic', `https://music.amazon.com/search/${q}`),
		// Buy
		link('discogs', `https://www.discogs.com/search/?q=${q}&type=release`),
		link('ebay', `https://www.ebay.com/sch/i.html?_nkw=${q}&_sacat=176985`),
		// Lyrics
		link('genius', `https://genius.com/search?q=${q}`),
		// Info
		link('lastfm', `https://www.last.fm/search/tracks?q=${q}`),
	]
}

function generateArtistLinks(artistName: string): ServiceLink[] {
	const q = encodeURIComponent(artistName)
	return [
		// Music services
		link('youtube', `https://www.youtube.com/results?search_query=${q}`),
		link('spotify', `https://open.spotify.com/search/${q}/artists`),
		link('applemusic', `https://music.apple.com/search?term=${q}`),
		link('tidal', `https://listen.tidal.com/search/artists?q=${q}`),
		link('amazonmusic', `https://music.amazon.com/search/${q}`),
		// Info
		link('wikipedia', `https://en.wikipedia.org/wiki/Special:Search?search=${q}`),
		link('discogs', `https://www.discogs.com/search/?q=${q}&type=artist`),
		link('lastfm', `https://www.last.fm/search/artists?q=${q}`),
	]
}

// --- App ---
const app = new Hono()

// Static files with 10-minute cache
const STATIC_CACHE_CONTROL = "public, max-age=600"
app.use("/*", serveStatic({
	root: "./build/public",
	onFound: (_path, c) => { c.header("Cache-Control", STATIC_CACHE_CONTROL) }
}))
app.use("/*", serveStatic({
	root: "./public",
	onFound: (_path, c) => { c.header("Cache-Control", STATIC_CACHE_CONTROL) }
}))

// Cover art proxy with caching
app.get("/cover/:mbid", async (c) => {
	const mbid = c.req.param("mbid")
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mbid)) {
		return c.text("Invalid MBID", 400)
	}

	const dir = join(COVER_CACHE_DIR, mbid.slice(0, 2), mbid.slice(2, 4))
	const path = join(dir, `${mbid}.jpg`)
	const headers = { "Content-Type": "image/jpeg", "Cache-Control": `public, max-age=${COVER_CACHE_MAX_AGE}` }

	// Check cache
	try {
		const fileStat = await stat(path)
		return new Response(Bun.file(path), { headers })
	} catch {
		// File doesn't exist, will fetch
	}

	// Fetch from Cover Art Archive
	try {
		const res = await fetch(`https://coverartarchive.org/release-group/${mbid}/front-250`, {
			signal: AbortSignal.timeout(3000),
			redirect: "follow"
		})
		if (!res.ok) return c.text("Not found", 404)

		const data = await res.arrayBuffer()
		mkdir(dir, { recursive: true }).then(() => Bun.write(path, data)).catch(() => {})
		return new Response(data, { headers })
	} catch {
		return c.text("Failed to fetch cover", 502)
	}
})

// Home page
app.get("/", async (c) => {
	try {
		const recentResult = await pool.query(`
			SELECT * FROM popular_samples ORDER BY RANDOM() LIMIT 20
		`)

		return c.html(render("home", {
			title: null,
			canonicalUrl: `${SITE_URL}/`,
			relationCount: cachedRelationCount,
			recentSamples: recentResult.rows,
		}))
	} catch (err) {
		console.error("Home page error:", err)
		return c.html(render("home", {
			title: null,
			canonicalUrl: `${SITE_URL}/`,
			relationCount: cachedRelationCount,
			recentSamples: [],
		}))
	}
})

// Recording detail page
app.get("/recording/:id", async (c) => {
	const id = c.req.param("id")

	try {
		// Get recording details with first artist gid for linking
		const recordingResult = await pool.query(`
			SELECT r.gid, r.name, ac.name as artist_name, a.gid as artist_mbid
			FROM musicbrainz.recording r
			JOIN musicbrainz.artist_credit ac ON ac.id = r.artist_credit
			LEFT JOIN musicbrainz.artist_credit_name acn ON acn.artist_credit = ac.id AND acn.position = 0
			LEFT JOIN musicbrainz.artist a ON a.id = acn.artist
			WHERE r.gid = $1
		`, [id])

		if (recordingResult.rows.length === 0) {
			return c.html(render("error", {title: "Recording Not Found", status: 404, message: "Recording not found"}), 404)
		}

		const recording = recordingResult.rows[0]

		// Run all independent queries in parallel
		const [releaseResult, listensResult, relationsResult, urlsResult, youtubeSearchResult] = await Promise.all([
			// Get canonical release from lookup table
			pool.query(`
				SELECT c.release_mbid, rel.name as release_name, rg.gid as release_group_mbid,
					rgm.first_release_date_year as year
				FROM canonical_recording c
				LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
				LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
				LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rel.release_group
				WHERE c.recording_mbid = $1
			`, [id]),

			// Get listens directly
			pool.query(`SELECT listens FROM recording_listens WHERE recording_mbid = $1`, [id]),

			// Get all recording relationships: samples, remixes, versions
			pool.query(`
			WITH recording_relations AS (
				-- Step 1: Gather all related recordings in both directions
				-- Forward: this recording relates to others (e.g., "this samples X")
				-- Backward: others relate to this (e.g., "X samples this")
				--
				-- Link types grouped into categories:
				--   samples: 231=samples material, 232=mashes up, 227=DJ-mix
				--   remixes: 230=remix
				--   versions: 1239=instrumental, 226=karaoke, 1238=a cappella

				SELECT
					CASE
						WHEN l.link_type IN (231, 232, 227) THEN 'samples'
						WHEN l.link_type = 230 THEN 'remixes'
						WHEN l.link_type IN (1239, 226, 1238) THEN 'versions'
					END as category,
					'forward' as direction,
					r2.gid as target_id,
					r2.name as target_title,
					ac.name as target_artist
				FROM musicbrainz.l_recording_recording lrr
				JOIN musicbrainz.link l ON l.id = lrr.link
				JOIN musicbrainz.recording r1 ON r1.id = lrr.entity0
				JOIN musicbrainz.recording r2 ON r2.id = lrr.entity1
				JOIN musicbrainz.artist_credit ac ON ac.id = r2.artist_credit
				WHERE r1.gid = $1
				  AND l.link_type IN (231, 232, 227, 230, 1239, 226, 1238)

				UNION ALL

				SELECT
					CASE
						WHEN l.link_type IN (231, 232, 227) THEN 'samples'
						WHEN l.link_type = 230 THEN 'remixes'
						WHEN l.link_type IN (1239, 226, 1238) THEN 'versions'
					END as category,
					'backward' as direction,
					r2.gid as target_id,
					r2.name as target_title,
					ac.name as target_artist
				FROM musicbrainz.l_recording_recording lrr
				JOIN musicbrainz.link l ON l.id = lrr.link
				JOIN musicbrainz.recording r1 ON r1.id = lrr.entity1
				JOIN musicbrainz.recording r2 ON r2.id = lrr.entity0
				JOIN musicbrainz.artist_credit ac ON ac.id = r2.artist_credit
				WHERE r1.gid = $1
				  AND l.link_type IN (231, 232, 227, 230, 1239, 226, 1238)
			),
			with_metadata AS (
				-- Step 2: Join release/listen metadata for album art and sorting
				SELECT rr.*,
					rg.gid as release_group_mbid,
					rgm.first_release_date_year as year,
					COALESCE(rl.listens, 0) as listens
				FROM recording_relations rr
				LEFT JOIN canonical_recording c ON c.recording_mbid = rr.target_id
				LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
				LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
				LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rel.release_group
				LEFT JOIN recording_listens rl ON rl.recording_mbid = rr.target_id
			),
			deduplicated AS (
				-- Step 3: Deduplicate by title+artist to handle MusicBrainz data quality issues
				-- (multiple orphaned recordings with identical names)
				-- Prefer recordings with a release, then by listen count
				SELECT DISTINCT ON (category, direction, target_title, target_artist)
					category, direction, target_id, target_title, target_artist,
					release_group_mbid, year, listens
				FROM with_metadata
				ORDER BY category, direction, target_title, target_artist,
					release_group_mbid NULLS LAST, listens DESC
			)
			-- Step 4: Final output sorted by category, direction, then popularity
			SELECT category, direction, target_id, target_title, target_artist,
				release_group_mbid, year, listens
			FROM deduplicated
			ORDER BY category, direction, listens DESC
		`, [id]),

			// Get external URLs (YouTube, Spotify, etc.)
			pool.query(`
				SELECT u.url, lt.name as link_type
				FROM musicbrainz.l_recording_url lru
				JOIN musicbrainz.recording r ON r.id = lru.entity0
				JOIN musicbrainz.url u ON u.id = lru.entity1
				JOIN musicbrainz.link l ON l.id = lru.link
				JOIN musicbrainz.link_type lt ON lt.id = l.link_type
				WHERE r.gid = $1
				ORDER BY lt.name
			`, [id]),

			// YouTube Music search (runs in parallel, may not be needed if MusicBrainz has URL)
			searchYouTubeMusic(id, recording.artist_name, recording.name),
		])

		// Process release result
		let release = releaseResult.rows[0] || null
		const listens = listensResult.rows[0]?.listens || 0

		// Fallback: if no canonical release, find earliest official album
		if (!release?.release_group_mbid) {
			const fallbackResult = await pool.query(`
				SELECT rel.name as release_name, rg.gid as release_group_mbid,
					rgm.first_release_date_year as year
				FROM musicbrainz.recording r
				JOIN musicbrainz.track t ON t.recording = r.id
				JOIN musicbrainz.medium m ON m.id = t.medium
				JOIN musicbrainz.release rel ON rel.id = m.release
				JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
				LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rg.id
				WHERE r.gid = $1
				  AND (rel.status IS NULL OR rel.status = 1)
				  AND (rg.type IS NULL OR rg.type = 1)
				ORDER BY rgm.first_release_date_year ASC NULLS LAST
				LIMIT 1
			`, [id])
			if (fallbackResult.rows.length > 0) {
				release = { ...release, ...fallbackResult.rows[0] }
			}
		}

		// Categorize relations
		const relations = relationsResult.rows
		const samples = relations.filter((r: any) => r.category === 'samples' && r.direction === 'forward')
		const sampledBy = relations.filter((r: any) => r.category === 'samples' && r.direction === 'backward')
		const remixOf = relations.filter((r: any) => r.category === 'remixes' && r.direction === 'forward')
		const remixes = relations.filter((r: any) => r.category === 'remixes' && r.direction === 'backward')
		const versions = relations.filter((r: any) => r.category === 'versions')

		// Get YouTube video ID - prefer MusicBrainz URL, fall back to search result
		const existingUrlMap = mapUrlsByService(urlsResult.rows)
		let youtubeVideoId: string | null = null
		const existingYoutubeUrl = existingUrlMap.get('youtube')
		if (existingYoutubeUrl) {
			const match = existingYoutubeUrl.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/)
			youtubeVideoId = match?.[1] || null
		}
		if (!youtubeVideoId && youtubeSearchResult) {
			youtubeVideoId = youtubeSearchResult
			existingUrlMap.set('youtube', `https://www.youtube.com/watch?v=${youtubeVideoId}`)
		}

		const links = [
			{ id: 'musicbrainz', name: 'MusicBrainz', url: `https://musicbrainz.org/recording/${id}` },
			...generateSearchLinks(recording.artist_name, recording.name).map(l => ({
				...l,
				url: existingUrlMap.get(l.id) || l.url
			}))
		]

		// SEO metadata
		let description = `"${recording.name}" by ${recording.artist_name}`
		if (samples.length > 0 && sampledBy.length > 0) {
			description += ` samples ${samples.length} song${samples.length > 1 ? 's' : ''} and is sampled by ${sampledBy.length} song${sampledBy.length > 1 ? 's' : ''}.`
		} else if (samples.length > 0) {
			description += ` samples ${samples.length} song${samples.length > 1 ? 's' : ''}.`
		} else if (sampledBy.length > 0) {
			description += ` is sampled by ${sampledBy.length} song${sampledBy.length > 1 ? 's' : ''}.`
		} else {
			description += ` - explore sampling relationships on SampleBrainz.`
		}
		const ogImage = release?.release_group_mbid
			? `https://coverartarchive.org/release-group/${release.release_group_mbid}/front-500`
			: null

		// Schema.org structured data
		const schema: any = {
			"@context": "https://schema.org",
			"@type": "MusicRecording",
			"@id": `${SITE_URL}/recording/${id}`,
			name: recording.name,
			byArtist: {
				"@type": "MusicGroup",
				name: recording.artist_name,
				...(recording.artist_mbid && { "@id": `${SITE_URL}/artist/${recording.artist_mbid}` })
			}
		}
		if (release?.release_name) {
			schema.inAlbum = {
				"@type": "MusicAlbum",
				name: release.release_name,
				...(release.year && { datePublished: String(release.year) }),
				...(release.release_group_mbid && { image: `https://coverartarchive.org/release-group/${release.release_group_mbid}/front-500` })
			}
		}
		if (samples.length > 0) {
			schema.isBasedOn = samples.map((s: any) => ({
				"@type": "MusicRecording",
				"@id": `${SITE_URL}/recording/${s.target_id}`,
				name: s.target_title,
				byArtist: { "@type": "MusicGroup", name: s.target_artist }
			}))
		}

		return c.html(render("recording", {
			title: `${recording.name} by ${recording.artist_name}`,
			description,
			canonicalUrl: `${SITE_URL}/recording/${id}`,
			ogType: "music.song",
			ogImage,
			schema,
			recording: {
				id: recording.gid,
				title: recording.name,
				artist_name: recording.artist_name,
				artist_mbid: recording.artist_mbid,
			},
			release,
			listens,
			samples,
			sampledBy,
			remixOf,
			remixes,
			versions,
			links,
			youtubeVideoId,
		}))
	} catch (err) {
		console.error("Recording page error:", err)
		return c.html(render("error", {title: "Error", message: "Failed to load recording"}), 500)
	}
})

// Artist page - shows all sample relationships for an artist
app.get("/artist/:id", async (c) => {
	const id = c.req.param("id")

	try {
		// Fetch artist image from fanart.tv (1s timeout)
		const fetchFanart = async () => {
			if (!FANART_API_KEY) return { thumbnail: null, full: null }
			try {
				const res = await fetch(`https://webservice.fanart.tv/v3/music/${id}?api_key=${FANART_API_KEY}`, {
					signal: AbortSignal.timeout(1000)
				})
				if (!res.ok) return { thumbnail: null, full: null }
				const data = await res.json()
				const images = data.artistthumb?.length ? data.artistthumb : data.artistbackground
				const fullUrl = images?.[Math.floor(Math.random() * images.length)]?.url
				if (!fullUrl) return { thumbnail: null, full: null }
				return { thumbnail: fullUrl.replace('/fanart/', '/preview/'), full: fullUrl }
			} catch {
				return { thumbnail: null, full: null }
			}
		}

		// Run all queries in parallel
		const [artistResult, samplesResult, urlsResult, fanart] = await Promise.all([
			// Get artist details
			pool.query(`
				SELECT a.gid, a.name
				FROM musicbrainz.artist a
				WHERE a.gid = $1
			`, [id]),

			// Get all sample relationships for this artist
			pool.query(`
				WITH sample_links AS (
					SELECT array_agg(l.id) as ids FROM musicbrainz.link l WHERE l.link_type IN (69, 231)
				),
				artist_recordings AS (
					SELECT r.id, r.gid, r.name, r.artist_credit
					FROM musicbrainz.recording r
					JOIN musicbrainz.artist_credit_name acn ON acn.artist_credit = r.artist_credit AND acn.position = 0
					WHERE acn.artist = (SELECT id FROM musicbrainz.artist WHERE gid = $1)
				),
				sample_pairs AS (
					SELECT 'forward' as direction,
						ar.gid as sampler_gid, ar.name as sampler_title, ac1.name as sampler_artist,
						r2.gid as sampled_gid, r2.name as sampled_title, ac2.name as sampled_artist,
						COALESCE(rl.listens, 0) as listens
					FROM artist_recordings ar
					CROSS JOIN sample_links sl
					JOIN musicbrainz.artist_credit ac1 ON ac1.id = ar.artist_credit
					JOIN musicbrainz.l_recording_recording lrr ON lrr.entity0 = ar.id AND lrr.link = ANY(sl.ids)
					JOIN musicbrainz.recording r2 ON r2.id = lrr.entity1
					JOIN musicbrainz.artist_credit ac2 ON ac2.id = r2.artist_credit
					LEFT JOIN recording_listens rl ON rl.recording_mbid = ar.gid

					UNION ALL

					SELECT 'backward' as direction,
						r1.gid, r1.name, ac1.name,
						ar.gid, ar.name, ac2.name,
						COALESCE(rl.listens, 0)
					FROM artist_recordings ar
					CROSS JOIN sample_links sl
					JOIN musicbrainz.artist_credit ac2 ON ac2.id = ar.artist_credit
					JOIN musicbrainz.l_recording_recording lrr ON lrr.entity1 = ar.id AND lrr.link = ANY(sl.ids)
					JOIN musicbrainz.recording r1 ON r1.id = lrr.entity0
					JOIN musicbrainz.artist_credit ac1 ON ac1.id = r1.artist_credit
					LEFT JOIN recording_listens rl ON rl.recording_mbid = ar.gid
				)
				SELECT sp.direction,
					sp.sampler_gid as sampler_id, sp.sampler_title, sp.sampler_artist,
					rg1.gid as sampler_release_group_mbid, rgm1.first_release_date_year as sampler_year,
					sp.sampled_gid as sampled_id, sp.sampled_title, sp.sampled_artist,
					rg2.gid as sampled_release_group_mbid, rgm2.first_release_date_year as sampled_year,
					sp.listens
				FROM sample_pairs sp
				LEFT JOIN canonical_recording c1 ON c1.recording_mbid = sp.sampler_gid
				LEFT JOIN musicbrainz.release rel1 ON rel1.gid = c1.release_mbid
				LEFT JOIN musicbrainz.release_group rg1 ON rg1.id = rel1.release_group
				LEFT JOIN musicbrainz.release_group_meta rgm1 ON rgm1.id = rg1.id
				LEFT JOIN canonical_recording c2 ON c2.recording_mbid = sp.sampled_gid
				LEFT JOIN musicbrainz.release rel2 ON rel2.gid = c2.release_mbid
				LEFT JOIN musicbrainz.release_group rg2 ON rg2.id = rel2.release_group
				LEFT JOIN musicbrainz.release_group_meta rgm2 ON rgm2.id = rg2.id
				ORDER BY direction, listens DESC, sampler_title
			`, [id]),

			// Get external URLs (Spotify, YouTube, etc.)
			pool.query(`
				SELECT u.url, lt.name as link_type
				FROM musicbrainz.l_artist_url lau
				JOIN musicbrainz.artist a ON a.id = lau.entity0
				JOIN musicbrainz.url u ON u.id = lau.entity1
				JOIN musicbrainz.link l ON l.id = lau.link
				JOIN musicbrainz.link_type lt ON lt.id = l.link_type
				WHERE a.gid = $1
				ORDER BY lt.name
			`, [id]),

			fetchFanart(),
		])

		if (artistResult.rows.length === 0) {
			return c.html(render("error", {title: "Artist Not Found", status: 404, message: "Artist not found"}), 404)
		}

		const artist = artistResult.rows[0]

		// Split combined results by direction
		const samples = samplesResult.rows.filter((r: any) => r.direction === 'forward')
		const sampledBy = samplesResult.rows.filter((r: any) => r.direction === 'backward')

		// Generate artist links, replacing with existing URLs where available
		const existingUrlMap = mapUrlsByService(urlsResult.rows)
		const links = [
			{ id: 'musicbrainz', name: 'MusicBrainz', url: `https://musicbrainz.org/artist/${id}` },
			...generateArtistLinks(artist.name).map(l => ({
				...l,
				url: existingUrlMap.get(l.id) || l.url
			}))
		]

		// SEO metadata
		const sampleCount = samples.length
		const sampledByCount = sampledBy.length
		let description = `${artist.name}`
		if (sampleCount > 0 && sampledByCount > 0) {
			description += ` has ${sampleCount} song${sampleCount > 1 ? 's' : ''} that sample others and ${sampledByCount} song${sampledByCount > 1 ? 's' : ''} that have been sampled.`
		} else if (sampleCount > 0) {
			description += ` has ${sampleCount} song${sampleCount > 1 ? 's' : ''} that sample other recordings.`
		} else if (sampledByCount > 0) {
			description += ` has ${sampledByCount} song${sampledByCount > 1 ? 's' : ''} that have been sampled by others.`
		} else {
			description += ` - explore sampling relationships on SampleBrainz.`
		}

		// Schema.org structured data
		const schema: any = {
			"@context": "https://schema.org",
			"@type": "MusicGroup",
			"@id": `${SITE_URL}/artist/${id}`,
			name: artist.name,
			...(fanart.full && { image: fanart.full }),
			sameAs: [
				`https://musicbrainz.org/artist/${id}`,
				...Object.values(existingUrlMap)
			]
		}

		return c.html(render("artist", {
			title: artist.name,
			description,
			canonicalUrl: `${SITE_URL}/artist/${id}`,
			ogType: "music.musician",
			ogImage: fanart.full || fanart.thumbnail,
			schema,
			artist: {
				id: artist.gid,
				name: artist.name,
				thumbnail: fanart.thumbnail,
				full: fanart.full,
			},
			links,
			samples,
			sampledBy,
		}))
	} catch (err) {
		console.error("Artist page error:", err)
		return c.html(render("error", {title: "Error", message: "Failed to load artist"}), 500)
	}
})

// Search API - Manticore Search
app.get("/api/search", async (c) => {
	const q = c.req.query("q") || ""

	if (q.length < 2) {
		return c.json({hits: [], found: 0})
	}

	try {
		// Escape special characters for Manticore MATCH
		const escaped = q.replace(/(['"\\])/g, "\\$1")

		// Search Manticore with BM25 ranking and popularity boost
		const manticoreRes = await fetch(`${MANTICORE_URL}/sql?mode=raw`, {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: `SELECT mbid, recording_name, artist_name, listens, sqrt(listens+1)*weight() as score FROM recordings WHERE MATCH('${escaped}') ORDER BY score DESC LIMIT 30 OPTION ranker=bm25, field_weights=(recording_name=10, artist_name=15, artist_aliases=1)`,
		})

		if (!manticoreRes.ok) {
			throw new Error(`Manticore error: ${manticoreRes.status}`)
		}

		const manticoreData = await manticoreRes.json()
		const searchResults = manticoreData[0]?.data || []

		if (searchResults.length === 0) {
			return c.json({hits: [], found: 0})
		}

		// Get release group info from PostgreSQL for album art
		const mbids = searchResults.map((r: any) => r.mbid)
		const releaseResult = await pool.query(`
			SELECT c.recording_mbid as id, rg.gid as release_group_mbid, rgm.first_release_date_year as year
			FROM canonical_recording c
			LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
			LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
			LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rg.id
			WHERE c.recording_mbid = ANY($1)
		`, [mbids])

		// Build lookup map for release info
		const releaseMap = new Map(releaseResult.rows.map((r: any) => [r.id, r]))

		// Combine Manticore results with PostgreSQL release info
		const allHits = searchResults.map((r: any) => {
			const release = releaseMap.get(r.mbid) || {}
			return {
				id: r.mbid,
				recording_name: r.recording_name,
				artist_name: r.artist_name,
				listens: r.listens,
				release_group_mbid: release.release_group_mbid || null,
				year: release.year || null,
			}
		})

		// Deduplicate by (recording_name, artist_name) to handle MusicBrainz data quality issues
		// Results are already sorted by score, so we keep the first (best) match
		const seen = new Set<string>()
		const hits = allHits.filter((hit: any) => {
			const key = `${hit.recording_name}\0${hit.artist_name}`
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})

		return c.json({
			hits,
			found: hits.length,
		})
	} catch (err) {
		console.error("Search error:", err)
		return c.json({hits: [], found: 0}, 500)
	}
})

// 404 fallback for unmatched routes
app.notFound((c) => {
	return c.html(render("error", {title: "Page Not Found", status: 404, message: "Page not found"}), 404)
})

export default {
	port: PORT,
	hostname: "127.0.0.1",
	fetch: app.fetch,
}
