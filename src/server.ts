import {Hono} from "hono"
import {serveStatic} from "hono/bun"
import pug from "pug"
import {Pool} from "pg"

// --- Config ---
const PORT = parseInt(process.env.PORT || "3000")
const FANART_API_KEY = process.env.FANART_API_KEY || ""
const MIN_LISTEN_COUNT = 100

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

// Set similarity threshold on each new connection
pool.on("connect", (client) => {
	client.query("SET pg_trgm.similarity_threshold = 0.5")
})

// --- Helpers ---
function render(template: string, locals: Record<string, unknown> = {}): string {
	return pug.renderFile(`src/views/${template}.pug`, locals)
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

function generateSearchLinks(artist: string, title: string): ServiceLink[] {
	const q = encodeURIComponent(`${artist} ${title}`)

	const link = (id: string, url: string): ServiceLink => ({
		id,
		name: SERVICES[id] || id,
		url,
	})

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

	const link = (id: string, url: string): ServiceLink => ({
		id,
		name: SERVICES[id] || id,
		url,
	})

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

// SQL fragment for sample pair with canonical recording data
const SAMPLE_PAIR_SELECT = `
	r1.gid as sampler_id,
	r1.name as sampler_title,
	ac1.name as sampler_artist,
	rg1.gid as sampler_release_group_mbid,
	rgm1.first_release_date_year as sampler_year,
	r2.gid as sampled_id,
	r2.name as sampled_title,
	ac2.name as sampled_artist,
	rg2.gid as sampled_release_group_mbid,
	rgm2.first_release_date_year as sampled_year
`

const SAMPLE_PAIR_FROM = `
	FROM musicbrainz.l_recording_recording lrr
	JOIN musicbrainz.link l ON l.id = lrr.link
	JOIN musicbrainz.link_type lt ON lt.id = l.link_type
	JOIN musicbrainz.recording r1 ON r1.id = lrr.entity0
	JOIN musicbrainz.recording r2 ON r2.id = lrr.entity1
	JOIN musicbrainz.artist_credit ac1 ON ac1.id = r1.artist_credit
	JOIN musicbrainz.artist_credit ac2 ON ac2.id = r2.artist_credit
	LEFT JOIN canonical_recording c1 ON c1.recording_mbid = r1.gid
	LEFT JOIN canonical_recording c2 ON c2.recording_mbid = r2.gid
	LEFT JOIN musicbrainz.release rel1 ON rel1.gid = c1.release_mbid
	LEFT JOIN musicbrainz.release_group rg1 ON rg1.id = rel1.release_group
	LEFT JOIN musicbrainz.release_group_meta rgm1 ON rgm1.id = rel1.release_group
	LEFT JOIN musicbrainz.release rel2 ON rel2.gid = c2.release_mbid
	LEFT JOIN musicbrainz.release_group rg2 ON rg2.id = rel2.release_group
	LEFT JOIN musicbrainz.release_group_meta rgm2 ON rgm2.id = rel2.release_group
`

// --- App ---
const app = new Hono()

// Static files
app.use("/public/*", serveStatic({root: "./"}))

// Home page
app.get("/", async (c) => {
	try {
		const recentResult = await pool.query(`
			SELECT ${SAMPLE_PAIR_SELECT}
			${SAMPLE_PAIR_FROM}
			JOIN recording_listens rl1 ON rl1.recording_mbid = r1.gid
			JOIN recording_listens rl2 ON rl2.recording_mbid = r2.gid
			WHERE lt.name = 'samples material'
			  AND rl1.listens >= $1
			  AND rl2.listens >= $1
			ORDER BY RANDOM()
			LIMIT 20
		`, [MIN_LISTEN_COUNT])

		return c.html(render("home", {
			title: "SampleBrainz",
			recentSamples: recentResult.rows,
		}))
	} catch (err) {
		console.error("Home page error:", err)
		return c.html(render("home", {
			title: "SampleBrainz",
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
			return c.html(render("404", {title: "Recording Not Found"}), 404)
		}

		const recording = recordingResult.rows[0]

		// Get canonical release and listens from lookup tables
		const releaseResult = await pool.query(`
			SELECT c.release_mbid, rel.name as release_name, rg.gid as release_group_mbid,
				rgm.first_release_date_year as year, COALESCE(rl.listens, 0) as listens
			FROM canonical_recording c
			LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
			LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
			LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rel.release_group
			LEFT JOIN recording_listens rl ON rl.recording_mbid = c.recording_mbid
			WHERE c.recording_mbid = $1
		`, [id])

		const release = releaseResult.rows[0] || null
		const listens = release?.listens || 0

		// Get sampling relationships with canonical release for each recording
		const relationsResult = await pool.query(`
			SELECT
				r2.gid as target_id,
				r2.name as target_title,
				ac.name as target_artist,
				rg.gid as release_group_mbid,
				rgm.first_release_date_year as year,
				'forward' as direction,
				COALESCE(rl.listens, 0) as listens
			FROM musicbrainz.l_recording_recording lrr
			JOIN musicbrainz.link l ON l.id = lrr.link
			JOIN musicbrainz.link_type lt ON lt.id = l.link_type
			JOIN musicbrainz.recording r1 ON r1.id = lrr.entity0
			JOIN musicbrainz.recording r2 ON r2.id = lrr.entity1
			JOIN musicbrainz.artist_credit ac ON ac.id = r2.artist_credit
			LEFT JOIN canonical_recording c ON c.recording_mbid = r2.gid
			LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
			LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
			LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rel.release_group
			LEFT JOIN recording_listens rl ON rl.recording_mbid = r2.gid
			WHERE r1.gid = $1 AND lt.name = 'samples material'

			UNION ALL

			SELECT
				r2.gid as target_id,
				r2.name as target_title,
				ac.name as target_artist,
				rg.gid as release_group_mbid,
				rgm.first_release_date_year as year,
				'backward' as direction,
				COALESCE(rl.listens, 0) as listens
			FROM musicbrainz.l_recording_recording lrr
			JOIN musicbrainz.link l ON l.id = lrr.link
			JOIN musicbrainz.link_type lt ON lt.id = l.link_type
			JOIN musicbrainz.recording r1 ON r1.id = lrr.entity1
			JOIN musicbrainz.recording r2 ON r2.id = lrr.entity0
			JOIN musicbrainz.artist_credit ac ON ac.id = r2.artist_credit
			LEFT JOIN canonical_recording c ON c.recording_mbid = r2.gid
			LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
			LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
			LEFT JOIN musicbrainz.release_group_meta rgm ON rgm.id = rel.release_group
			LEFT JOIN recording_listens rl ON rl.recording_mbid = r2.gid
			WHERE r1.gid = $1 AND lt.name = 'samples material'

			ORDER BY direction, listens DESC
		`, [id])

		const relations = relationsResult.rows

		// Get external URLs (YouTube, Spotify, etc.)
		const urlsResult = await pool.query(`
			SELECT u.url, lt.name as link_type
			FROM musicbrainz.l_recording_url lru
			JOIN musicbrainz.recording r ON r.id = lru.entity0
			JOIN musicbrainz.url u ON u.id = lru.entity1
			JOIN musicbrainz.link l ON l.id = lru.link
			JOIN musicbrainz.link_type lt ON lt.id = l.link_type
			WHERE r.gid = $1
			ORDER BY lt.name
		`, [id])

		// Map existing MusicBrainz URLs by service ID
		const existingUrlMap = new Map<string, string>()
		for (const row of urlsResult.rows) {
			const id = getServiceId(row.url)
			if (id && !existingUrlMap.has(id)) {
				existingUrlMap.set(id, row.url)
			}
		}

		// Generate links, replacing with existing URLs where available
		const links = [
			{ id: 'musicbrainz', name: 'MusicBrainz', url: `https://musicbrainz.org/recording/${id}` },
			// { id: 'listenbrainz', name: 'ListenBrainz', url: `https://listenbrainz.org/player?recording_mbids=${id}` },
			...generateSearchLinks(recording.artist_name, recording.name).map(link => ({
				...link,
				url: existingUrlMap.get(link.id) || link.url
			}))
		]

		return c.html(render("recording", {
			title: recording.name,
			recording: {
				id: recording.gid,
				title: recording.name,
				artist_name: recording.artist_name,
				artist_mbid: recording.artist_mbid,
			},
			release,
			listens,
			relations,
			links,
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
		// Get artist details
		const artistResult = await pool.query(`
			SELECT a.gid, a.name
			FROM musicbrainz.artist a
			WHERE a.gid = $1
		`, [id])

		if (artistResult.rows.length === 0) {
			return c.html(render("404", {title: "Artist Not Found"}), 404)
		}

		const artist = artistResult.rows[0]

		// Fetch artist image from fanart.tv
		let artistImage = null
		let artistImageFull = null
		if (FANART_API_KEY) {
			try {
				const fanartRes = await fetch(`https://webservice.fanart.tv/v3/music/${id}?api_key=${FANART_API_KEY}`)
				if (fanartRes.ok) {
					const fanartData = await fanartRes.json()
					// Prefer artistthumb, fall back to artistbackground
					let fullUrl = null
					if (fanartData.artistthumb?.[0]?.url) {
						fullUrl = fanartData.artistthumb[0].url
					} else if (fanartData.artistbackground?.[0]?.url) {
						fullUrl = fanartData.artistbackground[0].url
					}
					if (fullUrl) {
						artistImageFull = fullUrl
						artistImage = fullUrl.replace('/fanart/', '/preview/')
					}
				}
			} catch (e) {
				// Fanart.tv fetch failed, continue without image
			}
		}

		// Get sample relationships for this artist (songs they made that sample others)
		const samplesResult = await pool.query(`
			SELECT ${SAMPLE_PAIR_SELECT}
			${SAMPLE_PAIR_FROM}
			JOIN musicbrainz.artist_credit_name acn ON acn.artist_credit = r1.artist_credit AND acn.position = 0
			LEFT JOIN recording_listens rl ON rl.recording_mbid = r1.gid
			WHERE lt.name = 'samples material' AND acn.artist = (SELECT id FROM musicbrainz.artist WHERE gid = $1)
			ORDER BY COALESCE(rl.listens, 0) DESC, sampler_title
		`, [id])

		// Get sample relationships for this artist (songs they made that are sampled by others)
		const sampledByResult = await pool.query(`
			SELECT ${SAMPLE_PAIR_SELECT}
			${SAMPLE_PAIR_FROM}
			JOIN musicbrainz.artist_credit_name acn ON acn.artist_credit = r2.artist_credit AND acn.position = 0
			LEFT JOIN recording_listens rl ON rl.recording_mbid = r2.gid
			WHERE lt.name = 'samples material' AND acn.artist = (SELECT id FROM musicbrainz.artist WHERE gid = $1)
			ORDER BY COALESCE(rl.listens, 0) DESC, sampled_title
		`, [id])

		// Get external URLs for this artist
		const urlsResult = await pool.query(`
			SELECT u.url, lt.name as link_type
			FROM musicbrainz.l_artist_url lau
			JOIN musicbrainz.artist a ON a.id = lau.entity0
			JOIN musicbrainz.url u ON u.id = lau.entity1
			JOIN musicbrainz.link l ON l.id = lau.link
			JOIN musicbrainz.link_type lt ON lt.id = l.link_type
			WHERE a.gid = $1
			ORDER BY lt.name
		`, [id])

		// Map existing MusicBrainz URLs by service ID
		const existingUrlMap = new Map<string, string>()
		for (const row of urlsResult.rows) {
			const serviceId = getServiceId(row.url)
			if (serviceId && !existingUrlMap.has(serviceId)) {
				existingUrlMap.set(serviceId, row.url)
			}
		}

		// Generate artist links, replacing with existing URLs where available
		const links = [
			{ id: 'musicbrainz', name: 'MusicBrainz', url: `https://musicbrainz.org/artist/${id}` },
			...generateArtistLinks(artist.name).map(link => ({
				...link,
				url: existingUrlMap.get(link.id) || link.url
			}))
		]

		return c.html(render("artist", {
			title: artist.name,
			artist: {
				id: artist.gid,
				name: artist.name,
				image: artistImage,
				imageFull: artistImageFull,
			},
			links,
			samples: samplesResult.rows,
			sampledBy: sampledByResult.rows,
		}))
	} catch (err) {
		console.error("Artist page error:", err)
		return c.html(render("error", {title: "Error", message: "Failed to load artist"}), 500)
	}
})

// Search API - ParadeDB BM25
app.get("/api/search", async (c) => {
	const q = c.req.query("q") || ""

	if (q.length < 2) {
		return c.json({hits: [], found: 0})
	}

	try {
		const result = await pool.query(`
			SELECT sub.id, sub.recording_name, sub.artist_name, rg.gid as release_group_mbid, sub.listens, sub.bm25_score
			FROM (
				SELECT
					sr.id,
					sr.recording_name,
					sr.artist_name,
					sr.listens,
					paradedb.score(sr.id) as bm25_score
				FROM search_recordings sr
				WHERE sr.id @@@ paradedb.parse(
					'recording_name:(' || $1 || ') OR artist_name:(' || $1 || ') OR artist_aliases:(' || $1 || ') OR recording_ngram:(' || $1 || ') OR artist_ngram:(' || $1 || ') OR aliases_ngram:(' || $1 || ')'
				)
				ORDER BY paradedb.score(sr.id) DESC
				LIMIT 20000
			) sub
			LEFT JOIN canonical_recording c ON c.recording_mbid = sub.id
			LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
			LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
			ORDER BY sub.bm25_score * power(sub.listens + 2, 0.2) DESC
			LIMIT 30
		`, [q])

		return c.json({
			hits: result.rows,
			found: result.rows.length,
		})
	} catch (err) {
		console.error("Search error:", err)
		return c.json({hits: [], found: 0}, 500)
	}
})

export default {
	port: PORT,
	fetch: app.fetch,
}
