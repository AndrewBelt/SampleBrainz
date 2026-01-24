const searchbox = document.getElementById("searchbox")!
const overlay = document.getElementById("search-overlay")!
const hits = document.getElementById("hits")!

let debounceTimer: number

// Create search input
const input = document.createElement("input")
input.type = "text"
input.placeholder = "Search..."
input.className = "search-input"
searchbox.appendChild(input)

input.addEventListener("input", () => {
	clearTimeout(debounceTimer)
	debounceTimer = setTimeout(() => search(input.value), 150)
})

input.addEventListener("keydown", (e) => {
	if (e.key === "Escape") {
		input.value = ""
		search("")
		input.blur()
	}
})

async function search(query: string) {
	if (query.length < 2) {
		overlay.classList.remove("active")
		hits.innerHTML = ""
		return
	}

	overlay.classList.add("active")

	try {
		const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`)
		const data = await res.json()

		if (data.hits.length === 0) {
			hits.innerHTML = `<div class="no-results">No recordings found</div>`
			return
		}

		hits.innerHTML = data.hits.map((hit: any) => `
			<a class="hit" href="/recording/${hit.id}">
				<div class="hit-art" style="background-image: url('${hit.release_group_mbid ? `/cover/${hit.release_group_mbid}` : ""}'), url('/placeholder.svg')"></div>
				<div class="hit-info">
					<span class="hit-title">${escapeHtml(hit.recording_name)}</span>
					<span class="hit-artist">${escapeHtml(hit.artist_name)}${hit.year ? ` <span class="year">(${hit.year})</span>` : ""}</span>
				</div>
			</a>
		`).join("")
	} catch (err) {
		hits.innerHTML = `<div class="no-results">Search failed</div>`
	}
}

function escapeHtml(text: string): string {
	const div = document.createElement("div")
	div.textContent = text
	return div.innerHTML
}
