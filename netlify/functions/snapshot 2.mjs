const MARKETS = {
	NQ: {price: "NQ=F", chain: "QQQ", proxy: "QQQ"},
	ES: {price: "ES=F", chain: "_SPX", proxy: "^GSPC"},
	QQQ: {price: "QQQ", chain: "QQQ", proxy: "QQQ"},
	SPX: {price: "^GSPC", chain: "_SPX", proxy: "^GSPC"},
	BTC: {price: "BTC-USD", chain: "BTC", proxy: "BTC-USD"},
}
const OCC = /^[A-Z]+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/
const DAY = 86400000
const cache = new Map()

// Cache survives only while the function instance stays warm.
async function get(url, ttl, parse) {
	const hit = cache.get(url)
	if (hit && Date.now() - hit.at < ttl * 1000) return hit.value
	try {
		const response = await fetch(url, {headers: {"User-Agent": "Mozilla/5.0"}, signal: AbortSignal.timeout(20000)})
		if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`)
		const value = parse(await response.text())
		cache.set(url, {at: Date.now(), value})
		return value
	} catch (error) {
		if (hit) return hit.value
		throw error
	}
}

// Eastern wall-clock time expressed as a UTC timestamp, to compare with expiry closes.
function easternNow() {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
		timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric",
		hour: "numeric", minute: "numeric", hourCycle: "h23",
	}).formatToParts(new Date()).map(x => [x.type, +x.value]))
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
}

const candles = (symbol, interval = "5m", range = "5d", ttl = 60) => get(
	`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=true`,
	ttl,
	text => {
		const result = JSON.parse(text).chart.result[0]
		const q = result.indicators.quote[0]
		return (result.timestamp ?? []).map((t, i) => [t, q.open[i], q.high[i], q.low[i], q.close[i]])
			.filter(row => row.every(v => v != null))
	})

const fred = series => get(
	`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${series}&cosd=${new Date(Date.now() - 120 * DAY).toISOString().slice(0, 10)}`,
	3600,
	text => text.trim().split("\n").slice(1).map(line => parseFloat(line.split(",")[1])).filter(Number.isFinite))

function greeks(spot, strike, years, vol) {
	const root = vol * Math.sqrt(years)
	const d1 = (Math.log(spot / strike) + .5 * vol * vol * years) / root
	const d2 = d1 - root
	const pdf = Math.exp(-.5 * d1 * d1) / Math.sqrt(2 * Math.PI)
	return [pdf / (spot * root), -pdf * d2 / vol, pdf * d2 / (2 * years)]
}

const cdf = x => {
	const t = 1 / (1 + .2316419 * Math.abs(x))
	const tail = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * t * (.31938153 + t * (-.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
	return x > 0 ? 1 - tail : tail
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]

// Deribit publishes IV but no greeks, so they are modelled here. OI is in BTC.
async function bitcoinChain() {
	const {result} = await get("https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option", 120, JSON.parse)
	const now = Date.now()
	const spot = result[0].estimated_delivery_price
	const contracts = []
	for (const item of result) {
		const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+)-([CP])$/.exec(item.instrument_name)
		if (!m || !item.open_interest || !item.mark_iv) continue
		const date = Date.UTC(2000 + +m[3], MONTHS.indexOf(m[2]), +m[1])
		const close = date + 8 * 3600000
		const strike = +m[4], side = m[5]
		if (close <= now || Math.abs(strike / spot - 1) > .2) continue
		const vol = item.mark_iv / 100
		const years = Math.max(close - now, 3600000) / 31536000000
		const d1 = (Math.log(spot / strike) + .5 * vol * vol * years) / (vol * Math.sqrt(years))
		const [gamma] = greeks(spot, strike, years, vol)
		const delta = cdf(d1) - (side === "P" ? 1 : 0)
		const theta = -spot * Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI) * vol / (2 * Math.sqrt(years)) / 365
		contracts.push({date, close, side, strike, size: item.open_interest, oi: item.open_interest, row: {iv: vol, gamma, delta, theta}})
	}
	return {spot, now, contracts}
}

async function equityChain(symbol) {
	const {data} = await get(`https://cdn.cboe.com/api/global/delayed_quotes/options/${symbol}.json`, 300, JSON.parse)
	const spot = +data.current_price
	const now = easternNow()
	const contracts = []

	for (const row of data.options) {
		const m = OCC.exec(row.option)
		if (!m || !row.open_interest) continue
		const date = Date.UTC(2000 + +m[1], m[2] - 1, +m[3])
		const close = date + 16 * 3600000
		const strike = m[5] / 1000
		if (close <= now || Math.abs(strike / spot - 1) > .12) continue
		contracts.push({date, close, side: m[4], strike, row, size: row.open_interest * 100, oi: row.open_interest})
	}
	return {spot, now, contracts}
}

async function levels(symbol, expiry) {
	const {spot, now, contracts} = await (symbol === "BTC" ? bitcoinChain() : equityChain(symbol))
	if (!contracts.length) throw new Error("no live contracts in chain")

	const dates = [...new Set(contracts.map(c => c.date))].sort((a, b) => a - b)
	const keep = expiry === "next" ? [dates[1] ?? dates[0]]
		: expiry === "week" ? dates.filter(d => d <= dates[0] + 6 * DAY)
		: [dates[0]]

	const strikes = new Map(), model = []
	for (const {date, close, side, strike, row, size, oi} of contracts) {
		if (!keep.includes(date)) continue
		const sign = side === "C" ? 1 : -1
		const vol = row.iv || 0
		const years = Math.max(close - now, 3600000) / 31536000000
		if (!strikes.has(strike)) strikes.set(strike, {strike, gamma: 0, vanna: 0, charm: 0, delta: 0, theta: 0, oi: 0})
		const b = strikes.get(strike)
		b.gamma += sign * (row.gamma || 0) * size * spot * spot * .01
		b.delta += (row.delta || 0) * size * spot
		b.theta += (row.theta || 0) * size
		b.oi += sign * oi
		if (vol > 0) {
			const [, vanna, charm] = greeks(spot, strike, years, vol)
			b.vanna += sign * vanna * size * spot * .01
			b.charm += sign * charm * size * spot / 365
			model.push([strike, years, vol, sign * size])
		}
	}

	// Gamma flip: the zero crossing of modelled net gamma closest to spot.
	const grid = Array.from({length: 61}, (_, i) => spot * (.94 + i * .002))
	const values = grid.map(p => model.reduce((sum, [k, t, v, w]) => sum + greeks(p, k, t, v)[0] * w, 0) * p * p * .01)
	const crossings = []
	for (let i = 0; i < 60; i++) {
		if (values[i] * values[i + 1] < 0) crossings.push(grid[i] - values[i] * (grid[i + 1] - grid[i]) / (values[i + 1] - values[i]))
	}
	crossings.sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot))

	const list = [...strikes.values()].sort((a, b) => a.strike - b.strike)
	const calls = list.filter(s => s.gamma > 0).sort((a, b) => b.gamma - a.gamma)
	const puts = list.filter(s => s.gamma < 0).sort((a, b) => a.gamma - b.gamma)

	return {
		spot,
		net: list.reduce((sum, s) => sum + s.gamma, 0),
		flip: crossings[0] ?? null,
		callWall: calls[0]?.strike ?? null,
		callWall2: calls[1]?.strike ?? null,
		putWall: puts[0]?.strike ?? null,
		putWall2: puts[1]?.strike ?? null,
		expiries: keep.map(d => new Date(d).toLocaleDateString("en-GB", {weekday: "short", day: "2-digit", month: "short", timeZone: "UTC"})),
		strikes: list,
	}
}

async function ratio(market) {
	if (market.price === market.proxy) return 1
	const [future, proxy] = await Promise.all([candles(market.price), candles(market.proxy)])
	const byTime = new Map(proxy.map(row => [row[0], row[4]]))
	const shared = future.filter(row => byTime.has(row[0])).at(-1)
	return shared ? shared[4] / byTime.get(shared[0]) : future.at(-1)[4] / proxy.at(-1)[4]
}

const factor = (name, value, threshold, detail) =>
	({name, score: Math.abs(value) < threshold ? 0 : Math.sign(value), detail})

const signed = (v, d = 0) => (v >= 0 ? "+" : "") + v.toFixed(d)
const price = v => v.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2})

async function bias(market, gex, scale) {
	const daily = candles(market.price, "1d", "3mo", 600)
	const jobs = {
		"Real yield": async () => {
			const s = await fred("DFII10")
			const move = (s.at(-1) - s.at(-6)) * 100
			return factor("Real 10-year yield", -move, 3, `${s.at(-1).toFixed(2)}%, ${signed(move)} bp over 5 sessions`)
		},
		"Policy gap": async () => {
			const [two, funds] = await Promise.all([fred("DGS2"), fred("DFF")])
			const gap = (two.at(-1) - funds.at(-1)) * 100
			const move = gap - (two.at(-6) - funds.at(-1)) * 100
			return factor("2Y minus Fed funds", -move, 4, `${signed(gap)} bp, ${signed(move)} bp over 5 sessions`)
		},
		"Conditions": async () => {
			const s = await fred("NFCI")
			const move = s.at(-1) - s.at(-5)
			return factor("Financial conditions", -move, .02, `NFCI ${s.at(-1).toFixed(2)}, ${signed(move, 2)} over 4 weeks`)
		},
		"Trend": async () => {
			const closes = (await daily).map(r => r[4])
			const last = closes.slice(-20)
			const mean = last.reduce((a, b) => a + b, 0) / last.length
			const gap = (closes.at(-1) / mean - 1) * 100
			return factor("Trend vs 20-day average", gap, .25, `${signed(gap, 2)}% from ${price(mean)}`)
		},
		"Momentum": async () => {
			const closes = (await daily).map(r => r[4])
			const move = (closes.at(-1) / closes.at(-2) - 1) * 100
			return factor("Last daily move", move, .2, `${signed(move, 2)}%`)
		},
	}

	const names = Object.keys(jobs)
	const results = await Promise.allSettled(names.map(n => jobs[n]()))
	const factors = results.filter(r => r.status === "fulfilled").map(r => r.value)
	const errors = results.flatMap((r, i) => r.status === "rejected" ? [`${names[i]}: ${r.reason.message}`] : [])

	if (gex?.flip) {
		const gap = (gex.spot / gex.flip - 1) * 100
		factors.push(factor("Gamma flip", gap, .1, `${Math.abs(gap).toFixed(2)}% ${gap > 0 ? "above" : "below"} ${price(gex.flip * scale)}`))
	}

	const score = factors.reduce((sum, f) => sum + f.score, 0)
	const strength = factors.length ? Math.abs(score) / factors.length : 0
	return {
		call: score >= 2 ? "Bullish" : score <= -2 ? "Bearish" : "Neutral",
		conviction: strength >= .66 ? "High" : strength >= .33 ? "Medium" : "Low",
		score, factors, errors,
	}
}

const MACRO = [
	["VIXCLS", "VIX", ""], ["DGS2", "2-year yield", "%"], ["DGS10", "10-year yield", "%"], ["T10Y2Y", "10Y minus 2Y", "%"],
	["T10YIE", "10-year inflation expectation", "%"], ["BAMLH0A0HYM2", "High-yield spread", "%"],
	["DTWEXBGS", "Broad dollar index", ""], ["DFF", "Fed funds rate", "%"],
]

async function macro() {
	const results = await Promise.allSettled(MACRO.map(([id]) => fred(id)))
	const rows = results.flatMap((r, i) => {
		if (r.status !== "fulfilled" || r.value.length < 6) return []
		const [, name, unit] = MACRO[i]
		return [{name, unit, value: r.value.at(-1), change: r.value.at(-1) - r.value.at(-6)}]
	})
	if (!rows.length) throw new Error("FRED unavailable")
	return rows
}

// Yahoo's ^TNX quotes the 10-year yield directly, in percent.
async function tenYear() {
	const rows = await candles("^TNX", "5m", "5d", 60)
	const last = rows.at(-1)
	const day = t => new Date(t * 1000).toLocaleDateString("en-US", {timeZone: "America/New_York"})
	const previous = rows.filter(r => day(r[0]) !== day(last[0])).at(-1)
	return {value: last[4], change: previous ? (last[4] - previous[4]) * 100 : null, time: last[0]}
}

// 2YY=F is CME 2-year yield futures, not the cash 2-year yield.
const INTRADAY = [
	{name: "US 10Y", symbol: "^TNX", unit: "bp"},
	{name: "2Y futures", symbol: "2YY=F", unit: "bp"},
	{name: "DXY", symbol: "DX-Y.NYB", unit: "pts"},
]
const STALE = 1800

// Changes between completed 5-minute candles. A missing candle stays null: nothing is filled in.
function intradayMoves(rows, now, scale) {
	const closes = new Map(rows.map(r => [r[0] - r[0] % 300, r[4]]))
	const times = [...closes.keys()].sort((a, b) => a - b)
	if (!times.some(t => closes.has(t - 300))) throw new Error("no 5-minute candles returned")

	// While the feed is live its newest candle may still be forming, even if the feed is delayed.
	const live = now - times.at(-1) < STALE
	if (live) times.pop()
	const start = times.at(-1), value = closes.get(start)
	const stale = !live || now - (start + 300) > STALE
	const move = minutes => {
		const before = closes.get(start - minutes * 60)
		return stale || before == null ? null : (value - before) * scale
	}
	return {value, time: start + 300, stale, m5: move(5), m15: move(15), h1: move(60)}
}

async function intraday() {
	const now = Date.now() / 1000
	// Settled one by one, so a failed ticker cannot take the others down.
	const results = await Promise.allSettled(INTRADAY.map(async ({symbol, unit}) =>
		intradayMoves(await candles(symbol, "5m", "5d", 30), now, unit === "bp" ? 100 : 1)))
	return INTRADAY.map((item, i) => results[i].status === "fulfilled"
		? {...item, ...results[i].value}
		: {...item, error: results[i].reason.message})
}

const calendar = async () =>(await get("https://nfs.faireconomy.media/ff_calendar_thisweek.json", 3600, JSON.parse))
	.filter(e => e.country === "USD" && (e.impact === "High" || e.impact === "Medium"))

const news = symbol => get(
	`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`,
	600,
	xml => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 10).map(([, item]) => {
		const tag = name => (item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "")
			.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
		return {title: tag("title"), link: tag("link"), date: tag("pubDate")}
	}))

export default async request => {
	const params = new URL(request.url).searchParams
	const name = params.get("market") ?? "NQ"
	if (!Object.hasOwn(MARKETS, name)) return new Response("unknown market", {status: 400})

	const market = MARKETS[name]
	const out = {market: name, errors: []}
	const attempt = async (key, job) => {
		try {
			out[key] = await job()
		} catch (error) {
			out[key] = null
			out.errors.push(`${key}: ${error.message}`)
		}
	}

	await Promise.all([
		attempt("candles", () => candles(market.price)),
		attempt("gex", () => levels(market.chain, params.get("expiry") ?? "0dte")),
		attempt("scale", () => ratio(market)),
		attempt("calendar", calendar),
		attempt("macro", macro),
		attempt("tnx", tenYear),
		attempt("intraday", intraday),
		attempt("spy", () => ratio({price: market.price, proxy: "SPY"})),
		attempt("news", () => news(market.proxy)),
	])
	await attempt("bias", () => bias(market, out.gex, out.scale ?? 1))

	return Response.json(out, {headers: {"Cache-Control": "no-store"}})
}

export const config = {path: "/api/snapshot"}
