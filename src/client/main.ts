import "instantsearch.css/themes/satellite-min.css"
import instantsearch from "instantsearch.js"
import {searchBox, hits, configure} from "instantsearch.js/es/widgets"

const overlay = document.getElementById("search-overlay")

function showOverlay(show: boolean) {
	if (overlay) overlay.classList.toggle("active", show)
}

const searchClient = {
	async search(requests: Array<{params: {query?: string}}>) {
		const query = requests[0]?.params?.query || ""

		showOverlay(query.length >= 2)

		const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`)
		const data = await response.json()

		return {
			results: [{
				hits: data.hits.map((hit: any) => ({...hit, objectID: hit.id})),
				nbHits: data.found,
				page: 0,
				nbPages: 1,
				hitsPerPage: 30,
				processingTimeMS: 0,
			}]
		}
	}
}

const search = instantsearch({
	indexName: "songs",
	searchClient,
})

search.addWidgets([
	configure({
		hitsPerPage: 30
	}),

	searchBox({
		container: "#searchbox",
		placeholder: "Search...",
		showSubmit: false,
		showReset: true,
		queryHook(query, refine) {
			clearTimeout((window as any).__searchDebounce)
			;(window as any).__searchDebounce = setTimeout(() => refine(query), 150)
		},
	}),

	hits({
		container: "#hits",
		templates: {
			item: (hit: any, {html}: any) => html`
				<a class="hit" href="/recording/${hit.id}">
					<div class="hit-art" style="background-image: url('${hit.release_group_mbid ? `/cover/${hit.release_group_mbid}` : ''}'), url('/placeholder.svg')"></div>
					<div class="hit-info">
						<span class="hit-title">${hit.recording_name}</span>
						<span class="hit-artist">${hit.artist_name}${hit.year ? html` <span class="year">(${hit.year})</span>` : ''}</span>
					</div>
				</a>
			`,
			empty: (_: any, {html}: any) => html`
				<div class="no-results">No recordings found</div>
			`,
		},
	}),
])

search.start()

// Prevent Enter from defocusing search
document.querySelector("#searchbox form")?.addEventListener("submit", (e) => {
	e.preventDefault()
})
