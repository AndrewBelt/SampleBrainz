
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!

function clearChildren(el: Element): void {
	while (el.firstChild) {
		el.removeChild(el.firstChild)
	}
}

type Child = Node | string | number | null | undefined | Child[] | (() => Child)

function appendNode(el: Element, child: Child): void {
	if (typeof child === "function") {
		child = child()
	}
	if (child == null) {
		return
	} else if (child instanceof Node) {
		el.appendChild(child)
	} else if (Array.isArray(child)) {
		for (const c of child) {
			appendNode(el, c)
		}
	} else {
		el.appendChild(document.createTextNode(String(child)))
	}
}

function node(tag: string, attrs: Record<string, string | boolean | EventListener> = {}, ...children: Child[]): HTMLElement {
	const el = document.createElement(tag)
	for (const [attr, value] of Object.entries(attrs)) {
		if (typeof value === "function") {
			el.addEventListener(attr.replace(/^on/, ""), value as EventListener)
		} else if (value === true) {
			el.setAttribute(attr, "")
		} else if (value === false) {
			// Skip false boolean attributes
		} else {
			el.setAttribute(attr, value)
		}
	}
	for (const child of children) {
		appendNode(el, child)
	}
	return el
}

let debounceTimer: number
let currentSearchId = 0
let lastReceivedSearchId = 0

function searchClearUpdate() {
	const query: string = $<HTMLInputElement>("#search-input").value
	$("#search-clear").classList.toggle("hidden", !query)
}

function searchClear() {
	$<HTMLInputElement>("#search-input").value = ""
	searchClearUpdate()
	search("")
	$<HTMLInputElement>("#search-input").focus()
}

$("#search-clear").addEventListener("click", searchClear)

$("#search-input").addEventListener("input", () => {
	searchClearUpdate()
	clearTimeout(debounceTimer)
	debounceTimer = setTimeout(() => search($<HTMLInputElement>("#search-input").value), 150)
})

$("#search-input").addEventListener("keydown", (e) => {
	if ((e as KeyboardEvent).key === "Escape") {
		searchClear()
	}
})

async function search(query: string) {
	const searchId = ++currentSearchId
	const hitsEl = $("#hits")

	if (query.length < 2) {
		$("#search-overlay").classList.remove("active")
		clearChildren(hitsEl)
		return
	}

	$("#search-overlay").classList.add("active")

	try {
		const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`)
		if (!res.ok) throw new Error("Search failed")
		const data = await res.json()

		// Ignore stale responses
		if (searchId <= lastReceivedSearchId) return
		lastReceivedSearchId = searchId

		clearChildren(hitsEl)

		if (data.hits.length === 0) {
			hitsEl.appendChild(node("div", {class: "no-results"}, "No recordings found"))
			return
		}

		for (const hit of data.hits) {
			const artStyle = `background-image: url('${hit.release_group_mbid ? `/cover/${hit.release_group_mbid}` : ""}'), url('/placeholder.svg')`
			hitsEl.appendChild(
				node("a", {class: "hit", href: `/recording/${hit.id}`},
					node("div", {class: "hit-art", style: artStyle}),
					node("div", {class: "hit-info"},
						node("span", {class: "hit-title"}, hit.recording_name),
						node("span", {class: "hit-artist"},
							hit.artist_name,
							hit.year ? node("span", {class: "year"}, ` (${hit.year})`) : null
						)
					)
				)
			)
		}
	} catch (err) {
		if (searchId <= lastReceivedSearchId) return
		lastReceivedSearchId = searchId
		clearChildren(hitsEl)
		hitsEl.appendChild(node("div", {class: "no-results"}, "Search failed"))
	}
}
