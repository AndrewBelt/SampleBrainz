import {Pool} from "pg"
import {mkdir, stat} from "fs/promises"
import {join} from "path"

const COVER_CACHE_DIR = "cache/covers"
const DELAY_MS = 500 // delay between downloads to be polite

const pool = new Pool({
	host: process.env.POSTGRES_HOST || "localhost",
	port: parseInt(process.env.POSTGRES_PORT || "5432"),
	database: process.env.POSTGRES_DB || "musicbrainz_db",
	user: process.env.POSTGRES_USER || "musicbrainz",
	password: process.env.POSTGRES_PASSWORD || "musicbrainz",
})

async function isCached(mbid: string): Promise<boolean> {
	const dir = join(COVER_CACHE_DIR, mbid.slice(0, 2), mbid.slice(2, 4))
	const path = join(dir, `${mbid}.jpg`)
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

async function downloadCover(mbid: string): Promise<boolean> {
	const dir = join(COVER_CACHE_DIR, mbid.slice(0, 2), mbid.slice(2, 4))
	const path = join(dir, `${mbid}.jpg`)

	try {
		const res = await fetch(`https://coverartarchive.org/release-group/${mbid}/front-250`, {
			signal: AbortSignal.timeout(10000),
			redirect: "follow",
		})
		if (!res.ok) return false

		const data = await res.arrayBuffer()
		await mkdir(dir, {recursive: true})
		await Bun.write(path, data)
		return true
	} catch {
		return false
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms))
}

async function main() {
	console.log("Fetching release groups ordered by listen count...")

	// Get unique release_group_mbids for recordings with samples, ordered by listens
	const result = await pool.query(`
		SELECT DISTINCT ON (rg.gid)
			rg.gid as release_group_mbid,
			rg.name as album_name,
			ac.name as artist_name,
			COALESCE(rl.listens, 0) as listens
		FROM musicbrainz.l_recording_recording lrr
		JOIN musicbrainz.link l ON l.id = lrr.link AND l.link_type IN (69, 231)
		JOIN musicbrainz.recording r ON r.id = lrr.entity0 OR r.id = lrr.entity1
		LEFT JOIN canonical_recording c ON c.recording_mbid = r.gid
		LEFT JOIN musicbrainz.release rel ON rel.gid = c.release_mbid
		LEFT JOIN musicbrainz.release_group rg ON rg.id = rel.release_group
		LEFT JOIN musicbrainz.artist_credit ac ON ac.id = rg.artist_credit
		LEFT JOIN recording_listens rl ON rl.recording_mbid = r.gid
		WHERE rg.gid IS NOT NULL
		ORDER BY rg.gid, COALESCE(rl.listens, 0) DESC
	`)

	// Sort by listens descending
	const rows = result.rows.sort((a, b) => b.listens - a.listens)
	console.log(`Found ${rows.length} unique release groups`)

	let cached = 0
	let downloaded = 0
	let failed = 0

	for (let i = 0; i < rows.length; i++) {
		const {release_group_mbid, album_name, artist_name, listens} = rows[i]

		if (await isCached(release_group_mbid)) {
			cached++
			if (cached % 1000 === 0) {
				console.log(`Progress: ${i + 1}/${rows.length} - ${cached} cached, ${downloaded} downloaded, ${failed} failed`)
			}
			continue
		}

		const success = await downloadCover(release_group_mbid)
		if (success) {
			downloaded++
			console.log(`[${i + 1}/${rows.length}] Downloaded: ${artist_name} - ${album_name}`)
		} else {
			failed++
			if (failed % 100 === 0) {
				console.log(`[${i + 1}/${rows.length}] Failed: ${artist_name} - ${album_name} (total failed: ${failed})`)
			}
		}

		await sleep(DELAY_MS)
	}

	console.log(`\nDone!`)
	console.log(`Already cached: ${cached}`)
	console.log(`Downloaded: ${downloaded}`)
	console.log(`Failed: ${failed}`)

	await pool.end()
}

main().catch(console.error)
