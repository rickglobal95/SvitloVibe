// SvitloVibe: power cuts and the home battery in one Home Screen widget, for Scriptable.
// SvitloVibe's small starter script on the iPhone loads this file and gives it SETUP: the city, provider and group.
// Logins are kept only in the iPhone's Keychain and go only to Deye. It never sends a command to the inverter.

const QUEUE = SETUP.group, YASNO_REGION = SETUP.region, YASNO_DSO = SETUP.dso
const DEYE = "https://eu1-developer.deyecloud.com/v1.0"
const SITE = "https://rickglobal95.github.io/SvitloVibe/"
const REFRESH_MIN = 15

// The inverter's own use, measured: what the battery gives, for a load that Deye shows.
const INVERTER_W = 77, LOAD_FACTOR = 1.02
const STOPS_AT = 10

const KEY = "svitlo.account", OLD_KEY = "svitlo-deye.account"
const CACHE = `svitlo-${YASNO_REGION}-${YASNO_DSO}-${QUEUE}.json`
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR
const ZONE = "Europe/Kiev"

const C = {
  bg: "#10161F", ink: "#F4F6FA", dim: "#9AA7B8", track: "#2A3443", card: "#1A2431",
  on: "#FFD166", cut: "#FF7B6B", cutBg: "#4B2A30", cutInk: "#FFC2B9", good: "#5BD68A", bolt: "#4A3600",
}
const col = (hex, a = 1) => new Color(hex, a)

// ---------- storage ----------
const fm = FileManager.local()
const cachePath = fm.joinPath(fm.libraryDirectory(), CACHE)
function readCache() {
  try { return fm.fileExists(cachePath) ? JSON.parse(fm.readString(cachePath)) : {} } catch (e) { return {} }
}
// What 1 kWh from the grid costs, in UAH. Each user sets it, and it stays when the login is forgotten.
const pricePath = fm.joinPath(fm.libraryDirectory(), "svitlo-price")
function toPrice(words) {
  const n = Number(String(words).trim().replace(",", "."))
  return n >= 0.01 && n <= 100 ? Math.round(n * 1000) / 1000 : null
}
let PRICE = (fm.fileExists(pricePath) && toPrice(fm.readString(pricePath))) || 4.32
function setPrice(words) {
  const n = toPrice(words)
  if (!n) throw new Error("Type the price of 1 kWh in ₴, like 4.32.")
  fm.writeString(pricePath, String(n))
  PRICE = n
}
function writeCache(c) { fm.writeString(cachePath, JSON.stringify(c)) }
function readAccount() { return Keychain.contains(KEY) ? JSON.parse(Keychain.get(KEY)) : null }
function writeAccount(a) { Keychain.set(KEY, JSON.stringify(a)) }

// ---------- schedule ----------
async function fetchSchedule() {
  const r = new Request(`https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/${YASNO_REGION}/dsos/${YASNO_DSO}/planned-outages`)
  r.timeoutInterval = 12
  const all = await r.loadJSON()
  if (!all || !all[QUEUE] || !all[QUEUE].today) throw new Error(`No schedule for queue ${QUEUE}`)
  return all[QUEUE]
}

// Turns Yasno's two days into absolute times. Cuts that touch across midnight become one.
function parseSchedule(group) {
  const days = [group.today, group.tomorrow].filter(d => d && d.date).map(d => {
    const start = Date.parse(d.date)
    return {
      start, end: start + 24 * HOUR, status: d.status,
      known: d.status === "ScheduleApplies",
      cuts: (d.slots || []).filter(s => s.type === "Definite")
        .map(s => ({ start: start + s.start * MIN, end: start + s.end * MIN })),
    }
  })
  const cuts = []
  for (const d of days) {
    if (!d.known) continue
    for (const c of d.cuts) {
      const last = cuts[cuts.length - 1]
      if (last && c.start <= last.end) last.end = Math.max(last.end, c.end)
      else cuts.push({ ...c })
    }
  }
  const known = days.filter(d => d.known)
  const knownUntil = known.length ? known[known.length - 1].end : 0
  // A cut that runs to the edge of the published schedule may well go on after it.
  for (const c of cuts) c.open = c.end >= knownUntil
  return { days, cuts, knownUntil }
}

// ---------- Deye ----------
async function deyePost(path, body, token) {
  const r = new Request(DEYE + path)
  r.method = "POST"
  r.timeoutInterval = 20
  r.headers = token
    ? { "Content-Type": "application/json", Authorization: "Bearer " + token }
    : { "Content-Type": "application/json" }
  r.body = JSON.stringify(body)
  return await r.loadJSON()
}

async function deyeLogin(a) {
  const j = await deyePost("/account/token?appId=" + encodeURIComponent(a.appId),
    { appSecret: a.appSecret, [a.user.includes("@") ? "email" : "username"]: a.user, password: a.passwordHash })
  if (!j || !j.success || !j.accessToken) {
    const e = new Error((j && j.msg) || "Deye login failed")
    e.rejected = true
    throw e
  }
  a.token = String(j.accessToken).replace(/^bearer\s+/i, "")
  a.tokenExpires = Date.now() + (Number(j.expiresIn) || 86400) * 1000
  a.rejectedAt = null
  return a
}

// One call with the saved token, and one new login if Deye no longer takes it.
async function deyeCall(a, path, body) {
  // After a refused login wait 6 hours, so a changed password cannot lock the account.
  const login = async () => {
    if (a.rejectedAt && Date.now() - a.rejectedAt < 6 * HOUR) throw new Error("Deye login was refused")
    try { await deyeLogin(a) } catch (e) { if (e.rejected) a.rejectedAt = Date.now(); writeAccount(a); throw e }
    writeAccount(a)
  }
  let fresh = false
  if (!a.token || Date.now() > a.tokenExpires - HOUR) { await login(); fresh = true }
  let j = await deyePost(path, body, a.token)
  if (j && !j.success && !fresh && (/token|auth/i.test(j.msg || "") || String(j.code).startsWith("2101"))) {
    await login()
    j = await deyePost(path, body, a.token)
  }
  if (!j || !j.success) {
    const e = new Error((j && j.msg) || "Deye did not answer")
    e.refused = !!j
    throw e
  }
  return j
}

const num = v => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v))
function toMs(v) {
  const n = num(v)
  if (n !== null) return n < 1e12 ? n * 1000 : n
  const p = Date.parse(v)
  return isNaN(p) ? null : p
}

// What Deye's inverter says now.
function parseInverter(j, now) {
  const dev = (j.deviceDataList || [])[0]
  if (!dev) throw new Error("No inverter data")
  const v = {}
  for (const x of dev.dataList || []) v[x.key] = x.value
  const hz = num(v.gridFrequency), battery = num(v.batteryPower)
  return {
    soc: num(v.soc), load: num(v.totalConsumptionPower), gridOn: hz === null ? null : hz > 10,
    charge: battery === null ? null : -battery, // Deye's batteryPower is plus when discharging
    bought: num(v.cumulativeEnergyPurchased), drawn: num(v.totalDischargingEnergy), // running totals, kWh
    kwh: batterySize(num(v.batteryRatedCapacity), num(v.batteryVoltage)),
    at: toMs(dev.collectionTime) || now,
  }
}
// The battery's size in kWh, from the Ah set in the inverter and the voltage that such a battery has.
function batterySize(ah, volt) {
  if (!ah || !volt) return null
  const usual = volt > 40 && volt < 60 ? 51.2 : volt > 20 && volt < 30 ? 25.6 : volt
  return Math.round(ah * usual / 100) / 10
}
async function fetchInverter(a) {
  return parseInverter(await deyeCall(a, "/device/latest", { deviceList: [a.deviceSn] }), Date.now())
}

// ---------- past days: energy from the grid and out of the battery ----------
const CHUNK = 119 * HOUR // Deye takes 5 days at most in one request
const POWERS = ["gridFrequency", "totalConsumptionPower", "batteryPower", "soc"], TOTALS = ["cumulativeEnergyPurchased", "totalDischargingEnergy"]
const PAST_V = 5 // the shape of what is kept of the past
const dayNames = {}
function dayKey(ms) {
  const h = Math.floor(ms / HOUR)
  if (!dayNames[h]) dayNames[h] = new Date(h * HOUR).toLocaleDateString("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
  return dayNames[h]
}
const halfHours = ms => (Number(clock(Math.floor(ms / HOUR) * HOUR).slice(0, 2)) % 24 + ms % HOUR / HOUR) * 2 // since midnight
const addDays = (key, n) => new Date(Date.parse(key + "T12:00:00Z") + n * DAY).toISOString().slice(0, 10)
const emptyPast = () => ({ v: PAST_V, days: {}, turns: [], cut: null, load: 0, on: null, at: null, kw: null })
// For each day: grid and battery, added up from the power readings, the grid by half hours, how many hours were read,
// and Deye's own running totals at its last reading.
function addSample(past, x) {
  if (past.at && x.at <= past.at) return
  const gap = past.at ? x.at - past.at : 0
  if (gap && gap <= 20 * MIN && past.kw) {
    const d = past.days[dayKey(past.at)]
    past.kw.forEach((kw, i) => { d.sum[i] += kw * gap / HOUR })
    if (d.h) {
      const i = Math.floor(halfHours(past.at))
      d.h[i] = Math.round((d.h[i] + past.kw[0] * gap / HOUR) * 1e5) / 1e5
      d.got = Math.round((d.got + gap / HOUR) * 1e4) / 1e4
    }
    if (past.cut && !past.cut.to) past.cut.kwh += past.load / 1000 * gap / HOUR
    if (past.fill && !past.fill.to) past.fill.kwh += past.charge / 1000 * gap / HOUR
  }
  if (gap > 20 * MIN) countFill(past, past.at, false) // nobody knows what happened in between
  const d = past.days[dayKey(x.at)] || (past.days[dayKey(x.at)] = { sum: [0, 0], total: [null, null], h: Array(48).fill(0), got: 0 })
  ;[x.bought, x.drawn].forEach((v, i) => { if (v > 0) d.total[i] = v })
  const load = x.load || 0, charge = x.charge || 0
  past.kw = [x.gridOn ? Math.max(0, load + charge) / 1000 : 0, Math.max(0, -charge) / 1000]
  // When the grid went and came back, to half the time between two readings.
  if (past.on !== null && past.on !== x.gridOn) {
    const t = gap > 20 * MIN && !past.on ? x.at : x.at - gap / 2
    past.turns.push([t, x.gridOn])
    countCut(past, t, x.gridOn)
  }
  const soc = typeof x.soc === "number" ? x.soc : null, was = gap <= 20 * MIN && typeof past.soc === "number" ? past.soc : soc
  countFill(past, x.at - (gap <= 20 * MIN ? gap / 2 : 0), x.gridOn && charge > CHARGING, soc === null ? was : Math.min(was, soc))
  past.soc = soc
  past.load = load
  past.charge = charge
  past.on = x.gridOn
  past.at = x.at
}
// What the home uses in the cut of now, or used in the last one. Flickers of less than 12 minutes do not start or end one.
function countCut(past, t, on) {
  const c = past.cut
  if (!on) {
    if (c && c.to && t - c.to < 12 * MIN) c.to = null
    else past.cut = { from: t, to: null, kwh: 0, last: c ? { ...c, last: null } : null }
  } else if (c) {
    c.to = t
    if (c.last && t - c.from < 12 * MIN) past.cut = c.last
  }
}
// The charge of now, or the last one. Pauses of less than 12 minutes do not end it, and top-ups of a full battery do not count.
const CHARGING = 150, TOP_UP = 0.2 // W, kWh
function countFill(past, t, on, soc) {
  const c = past.fill
  if (on) {
    if (!c || c.to) {
      if (c && t - c.to < 12 * MIN) c.to = null
      else past.fill = { from: t, to: null, kwh: 0, soc, last: c ? { ...c, last: null } : null }
    }
  } else if (c && !c.to) {
    c.to = t
    if (c.kwh < TOP_UP) past.fill = c.last
  }
}
async function readDays(a, past, from, to) {
  const read = points => deyeCall(a, "/device/historyRaw", {
    deviceSn: a.deviceSn, startTimestamp: Math.floor(from / 1000), endTimestamp: Math.floor(to / 1000), measurePoints: points,
  })
  const j = await read([...POWERS, ...TOTALS]).catch(() => read(POWERS))
  const rows = []
  for (const r of j.dataList || []) {
    const v = {}, at = toMs(r.time || r.collectionTime)
    for (const i of r.itemList || []) v[i.key] = num(i.value)
    if (at && typeof v.gridFrequency === "number") rows.push({
      at, gridOn: v.gridFrequency > 10, load: v.totalConsumptionPower, charge: -(v.batteryPower || 0),
      soc: v.soc, bought: v.cumulativeEnergyPurchased, drawn: v.totalDischargingEnergy,
    })
  }
  rows.sort((x, y) => x.at - y.at).forEach(x => addSample(past, x))
  return rows.length
}
// Reads what is new since the last time. The first time it reads 5 weeks, in parts: a widget has little
// time for one run, so it goes on in the next one. save() keeps each part.
async function readPast(a, past, save) {
  const now = Date.now(), late = () => config.runsInWidget && Date.now() - now > 10000
  if (!past || past.v !== PAST_V) past = { ...emptyPast(), seen: now - 7 * CHUNK, back: now - 7 * CHUNK, ready: false }
  for (;;) {
    const from = Math.max(past.at || 0, past.seen || 0), to = Math.min(now, from + CHUNK)
    if (to - from >= 4 * MIN) await readDays(a, past, from, to)
    if (to >= now) { past.ready = true; break }
    past.seen = to
    save(past)
    if (late()) break
  }
  // A charge kept by an older version has no level at its start: look it up once.
  const fill = past.fill
  if (past.ready && fill && fill.soc === undefined) {
    const part = emptyPast()
    await readDays(a, part, fill.from - 30 * MIN, Math.min(now, fill.from + 30 * MIN))
      .then(() => { fill.soc = part.fill ? part.fill.soc : null }, e => console.warn("Last charge: " + e.message))
  }
  if (past.ready) await readBack(a, past, now, late, save)
  const oldest = dayKey(now - 64 * DAY)
  for (const k of Object.keys(past.days)) if (k < oldest) delete past.days[k]
  past.turns = past.turns.filter(t => t[0] > now - 3 * DAY)
  return past
}
// Then, from there back to the 1st of last month, for the comparison. It stops where Deye has nothing older.
async function readBack(a, past, now, late, save) {
  const first = Date.parse(lastMonth(dayKey(now)) + "T00:00:00Z") - 3 * HOUR
  while (past.back > first && !late()) {
    const from = Math.max(first, past.back - CHUNK), part = emptyPast()
    let found = 0
    try { found = await readDays(a, part, from, past.back) } catch (e) {
      console.warn("Last month: " + e.message)
      if (!e.refused) return
      past.backFails = (past.backFails || 0) + 1
      if (past.backFails < 2) return
    }
    for (const [k, d] of Object.entries(part.days)) {
      const has = past.days[k]
      if (!has) { past.days[k] = d; continue }
      d.sum.forEach((v, i) => { has.sum[i] += v })
      d.h.forEach((v, i) => { has.h[i] += v })
      has.got += d.got
    }
    past.back = found ? from : 0
    save(past)
  }
}
// Today, this week from Monday, and this month from the 1st: a name and the first day of each.
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
function periods(now) {
  const today = dayKey(now), t = Date.parse(today + "T12:00:00Z")
  const monday = new Date(t - (new Date(t).getUTCDay() + 6) % 7 * DAY).toISOString().slice(0, 10)
  return [["Today", today], ["Week", monday], [MONTHS[Number(today.slice(5, 7)) - 1], today.slice(0, 8) + "01"]]
}
// Each day's kWh [from the grid, out of the battery], and whether that is the whole day.
function dailyUse(past) {
  const out = {}, before = [null, null]
  for (const k of Object.keys(past.days).sort()) {
    const d = past.days[k], steps = [false, false]
    const used = [0, 1].map(i => {
      const step = d.total[i] !== null && before[i] !== null ? d.total[i] - before[i] : -1
      steps[i] = step >= 0 && step < 300
      const v = steps[i] ? step : d.sum[i] // without running totals: the sum of the readings
      before[i] = d.total[i] !== null ? d.total[i] : before[i] === null ? null : before[i] + v
      return v
    })
    out[k] = { used, whole: d.got >= 20 || (steps[0] && !!past.days[addDays(k, -1)]) }
  }
  return out
}
// From that day until now.
function energy(past, first, now) {
  const last = dayKey(now), out = [0, 0]
  for (const [k, { used }] of Object.entries(dailyUse(past))) if (k >= first && k <= last) used.forEach((v, i) => { out[i] += v })
  return out
}
const lastMonth = key => addDays(key.slice(0, 8) + "01", -1).slice(0, 8) + "01"
// What came from the grid in the same part of yesterday, last week and last month: [kWh or null, its name].
function before(past, now) {
  const use = dailyUse(past), today = dayKey(now), [, [, monday]] = periods(now)
  const sofar = past.at && dayKey(past.at) === today ? halfHours(past.at) : 0
  const part = k => {
    if (!use[k] || !use[k].whole) return null
    const h = past.days[k].h || [], all = h.reduce((n, v) => n + v, 0), full = Math.floor(sofar)
    const done = h.reduce((n, v, i) => n + (i < full ? v : i === full ? v * (sofar - full) : 0), 0)
    return use[k].used[0] * (all ? done / all : sofar / 48)
  }
  const until = (first, last, cut) => {
    let n = 0
    for (let k = first; k <= last; k = addDays(k, 1)) {
      const v = k === last && cut ? part(k) : use[k] && use[k].whole ? use[k].used[0] : null
      if (v === null) return null
      n += v
    }
    return n
  }
  const first = lastMonth(today), end = addDays(today.slice(0, 8) + "01", -1), same = first.slice(0, 8) + today.slice(8)
  const name = MONTHS[Number(first.slice(5, 7)) - 1], exact = until(first, same > end ? end : same, same <= end)
  // Where Deye does not have the whole time: what the days that it has come to, on average.
  const known = Object.keys(use).filter(k => k >= first && k <= end && use[k].whole)
  const usual = known.length < 5 ? null : known.reduce((n, k) => n + use[k].used[0], 0) / known.length * (Number(today.slice(8)) - 1 + sofar / 48)
  return [
    [part(addDays(today, -1)), "yesterday"],
    [until(addDays(monday, -7), addDays(today, -7), true), "last week"],
    exact === null ? [usual, name.slice(0, 3) + " average"] : [exact, name],
  ]
}

// What the grid really did on this day: [from, to, on] until the last reading.
function realDay(past, day, now) {
  const end = Math.min(now, past.at || 0, day.end)
  if (end <= day.start) return null
  const turns = past.turns.filter(t => t[0] < end), inDay = turns.filter(t => t[0] > day.start), before = turns.filter(t => t[0] <= day.start).pop()
  const parts = []
  let from = day.start, on = before ? before[1] : inDay.length ? !inDay[0][1] : past.on
  for (const [at, next] of inDay) { parts.push([from, at, on]); from = at; on = next }
  parts.push([from, end, on])
  return parts
}
// How much earlier or later the power really went or came, to 5 minutes, as Deye reads every 5 minutes.
function shift(parts, at, toOn) {
  // Flickers of less than 12 minutes do not count as a switch.
  const calm = []
  parts.forEach(([a, b, on], i) => {
    const last = calm[calm.length - 1]
    if (last && (last[2] === on || (b - a < 12 * MIN && i < parts.length - 1))) last[1] = b
    else calm.push([a, b, on])
  })
  const hit = calm.slice(1).filter(x => x[2] === toOn && Math.abs(x[0] - at) < 3 * HOUR).sort((x, y) => Math.abs(x[0] - at) - Math.abs(y[0] - at))[0]
  if (!hit) return null
  const m = Math.round((hit[0] - at) / (5 * MIN)) * 5
  return m ? (m > 0 ? "+" : "−") + span(Math.abs(m) * MIN).replace(" ", "") : "✓"
}

// ---------- the two together ----------
function powerState(s, st, now) {
  // A reading of the last 20 minutes shows what the grid really does.
  const live = st && st.gridOn !== null && now - st.at < 20 * MIN ? st : null
  const day = s && s.days.find(d => now >= d.start && now < d.end)
  if (day && day.status === "EmergencyShutdowns") {
    return { kind: "emergency", on: !!live && live.gridOn, label: "Emergency", hero: live ? (live.gridOn ? "Power on" : "Power off") : "Any time", sub: "no schedule" }
  }
  if (!day || !day.known) {
    return { kind: "unknown", on: !live || live.gridOn, label: live ? (live.gridOn ? "Power on" : "Power off") : "Power", hero: "No plan", sub: "not published" }
  }
  const next = s.cuts.find(c => c.start > now) || null
  const prev = s.cuts.filter(c => c.end <= now).pop() || null
  let cut = s.cuts.find(c => now >= c.start && now < c.end)
  if (cut && live && live.gridOn && live.at > cut.start + 5 * MIN) {
    return { kind: "other", on: true, cut, label: "Power on", hero: "For now", sub: "cut till " + edge(cut) }
  }
  if (!cut && live && !live.gridOn) {
    if (next && next.start - now < 30 * MIN) cut = next // it came early
    else if (prev && now - prev.end < 3 * HOUR) {
      if (live.at > prev.end) return { kind: "other", on: false, next, label: "Still off", hero: "Overdue", sub: "due " + clock(prev.end) }
    } else return { kind: "other", on: false, next, label: "Power off", hero: "Unplanned", sub: next ? "next " + clock(next.start) : "not in the plan" }
  }
  if (cut) return { kind: "off", on: false, cut, from: cut.start, to: cut.end, label: "Power in", sub: cut.open ? clock(cut.end) + " or later" : "at " + clock(cut.end) }
  if (next) return { kind: "on", on: true, next, from: prev ? prev.end : day.start, to: next.start, label: "Cut in", sub: "at " + clock(next.start) }
  return { kind: "on", on: true, label: "Power on", hero: "No cuts", sub: s.knownUntil > day.end ? "also tomorrow" : "until 24:00" }
}

// How a battery fills, fitted to 35 days of charging: a steady speed up to 97%, then about 7 minutes for each 1%.
const CHARGE_LOSS = 1.05, SLOW_FROM = 97, SLOW_STEP = 7 * MIN
function charging(soc, watt, kwh) {
  const fill = (from, to) => Math.max(0, to - from) / 100 * kwh * CHARGE_LOSS * 1000 / watt * HOUR
  const knee = Math.max(soc, SLOW_FROM), steady = fill(soc, SLOW_FROM), slow = Math.max((100 - knee) * SLOW_STEP, fill(knee, 100))
  return {
    toFull: steady + slow,
    levelAfter: ms => (ms >= steady + slow ? 100 : ms > steady ? knee + (100 - knee) * (ms - steady) / slow : soc + (SLOW_FROM - soc) * ms / steady),
  }
}
// What the home used on average in the last cut of an hour or more, in W.
function cutLoad(past) {
  const c = past && past.cut, done = c && (c.to ? c : c.last)
  return done && done.to - done.from >= HOUR ? done.kwh * 1000 / ((done.to - done.from) / HOUR) : 0
}
function batteryState(st, a, p, now, past) {
  if (!st || st.soc === null || st.load === null) return null
  // On the grid Deye shows too little, often 0 W while the battery charges. Then at least the use of the last cut counts.
  const load = p.on ? Math.max(st.load, cutLoad(past)) : st.load
  const kwh = Math.max(0, st.soc - a.reserve) / 100 * a.batteryKwh
  const lastsFrom = k => k * 1000 / (load * LOAD_FACTOR + INVERTER_W) * HOUR, left = lastsFrom(kwh)
  if (p.on && st.charge > CHARGING && st.soc < 100) {
    const c = charging(st.soc, st.charge, a.batteryKwh), full = Math.max(now, st.at + c.toFull)
    if (p.kind !== "on" || !p.next) return { kwh, left, ok: true, charging: st.charge, fullAt: full, atCut: null }
    // Green if the battery will hold the next cut with the charge that it has by then.
    const level = c.levelAfter(p.next.start - st.at), ok = lastsFrom(Math.max(0, level - a.reserve) / 100 * a.batteryKwh) >= p.next.end - p.next.start
    return { kwh, left, ok, charging: st.charge, fullAt: full, atCut: level < 99.5 ? Math.round(level) : null }
  }
  const ok = p.kind === "off" ? now + left >= p.cut.end : p.kind === "on" && p.next ? left >= p.next.end - p.next.start : left >= 2 * HOUR
  // On the grid and full, or left just under full by the inverter: the battery only waits.
  return { kwh, left, ok, charging: 0, full: p.on && st.soc >= 95 && st.charge !== null && st.charge > -150 }
}

// ---------- words ----------
function clock(ms) {
  return new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kiev" })
}
function span(ms) {
  const m = Math.max(0, Math.round(ms / MIN)), h = Math.floor(m / 60), r = m % 60
  return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r}m`
}
const roughly = ms => (ms < 10 * MIN ? ms : Math.floor(ms / (10 * MIN)) * 10 * MIN) // an estimate, so no false minutes
const edge = c => (clock(c.end) === "00:00" ? "24:00" : clock(c.end))
const lasts = ms => (ms >= DAY ? "24h+" : span(roughly(ms)))
function watts(w) {
  if (w === null || w === undefined) return "–"
  return w < 1000 ? `${Math.round(w)} W` : `${(w / 1000).toFixed(1)} kW`
}

// ---------- drawing ----------
const fonts = { bold: s => Font.boldRoundedSystemFont(s), semibold: s => Font.semiboldSystemFont(s), regular: s => Font.systemFont(s) }
function canvas(w, h) {
  const dc = new DrawContext()
  dc.size = new Size(w, h)
  dc.opaque = false
  dc.respectScreenScale = true
  return dc
}
function roundRect(x, y, w, h, r) {
  const p = new Path(), k = Math.max(0, Math.min(r, w / 2, h / 2))
  p.addRoundedRect(new Rect(x, y, w, h), k, k)
  return p
}
function fillRect(dc, x, y, w, h, r, hex, a = 1) {
  if (w <= 0 || h <= 0) return
  dc.addPath(roundRect(x, y, w, h, r))
  dc.setFillColor(col(hex, a))
  dc.fillPath()
}
function shape(points, x, y, k, closed = true) {
  const p = new Path()
  points.forEach(([a, b], i) => { const at = new Point(x + a * k, y + b * k); i ? p.addLine(at) : p.move(at) })
  if (closed) p.closeSubpath()
  return p
}
function fillShape(dc, points, x, y, k, hex, a = 1) {
  dc.addPath(shape(points, x, y, k))
  dc.setFillColor(col(hex, a))
  dc.fillPath()
}
function stroke(dc, path, width, hex) {
  dc.addPath(path)
  dc.setStrokeColor(col(hex))
  dc.setLineWidth(width)
  dc.strokePath()
}
function write(dc, s, x, y, w, size, hex, align = "center", weight = "regular", a = 1) {
  dc.setFont(fonts[weight](size))
  dc.setTextColor(col(hex, a))
  if (align === "left") dc.setTextAlignedLeft()
  else if (align === "right") dc.setTextAlignedRight()
  else dc.setTextAlignedCenter()
  dc.drawTextInRect(s, new Rect(x, y, w, size * 1.3))
}
// Drawn on a grid of 16 x 16.
const BOLT = [[9.5, 1], [3, 9.2], [7, 9.2], [6.2, 15], [13, 6.6], [8.8, 6.6]]
const WARN = [[8, 1.5], [15.5, 14.5], [0.5, 14.5]]

// How much of this cut, or of this window with power, is still to go.
function dial(p, now, d) {
  const dc = canvas(d, d), mid = d / 2, r = mid - 4, tone = p.on ? C.on : C.cut
  const ring = share => {
    const n = Math.max(2, Math.ceil(90 * share)), pts = []
    for (let i = 0; i <= n; i++) {
      const t = -Math.PI / 2 + 2 * Math.PI * share * i / n
      pts.push([mid + r * Math.cos(t), mid + r * Math.sin(t)])
    }
    return pts
  }
  stroke(dc, shape(ring(1), 0, 0, 1), 7, p.on ? C.track : C.cutBg)
  const share = p.to ? Math.max(0.005, Math.min(1, (p.to - now) / (p.to - p.from))) : 1
  const arc = ring(share)
  stroke(dc, shape(arc, 0, 0, 1, share >= 1), 7, tone)
  if (share < 1) for (const [x, y] of [arc[0], arc[arc.length - 1]]) fillRect(dc, x - 3.5, y - 3.5, 7, 7, 3.5, tone)
  const k = d * 0.44 / 16, o = mid - 8 * k
  if (p.kind === "emergency") {
    fillShape(dc, WARN, o, o, k, tone)
    fillRect(dc, o + 7.3 * k, o + 6 * k, 1.4 * k, 4.5 * k, 0.5, C.bg)
    fillRect(dc, o + 7.3 * k, o + 11.5 * k, 1.4 * k, 1.4 * k, 0.5, C.bg)
  } else {
    fillShape(dc, BOLT, o, o, k, tone)
    if (!p.on) {
      const slash = [[2.5, 2], [14, 14]]
      stroke(dc, shape(slash, o, o, k, false), 4 * k, C.bg)
      stroke(dc, shape(slash, o, o, k, false), 1.7 * k, tone)
    }
  }
  return dc.getImage()
}

// The charge in figures at the top, and under it five cells of 20%. Green if it lasts through the cut, red if it does not.
function batteryPicture(d, b, w, h) {
  const known = !!d.account && !!d.station && d.station.soc !== null, soc = known ? Math.round(d.station.soc) : 0
  const dc = canvas(w, h), hex = (b ? b.ok : soc > 25) ? C.good : C.cut, small = w < 36
  const gap = 2, top = !known ? 9 : small ? 21 : 23, cell = (h - top - 5 - 4 * gap) / 5
  fillRect(dc, w * 0.32, 0, w * 0.36, 6, 2, C.dim)
  stroke(dc, roundRect(1, 5, w - 2, h - 6, 8), 2, C.dim)
  for (let i = 0; i < 5; i++) {
    const y = top + (4 - i) * (cell + gap), part = Math.min(1, Math.max(0, (soc - i * 20) / 20)), r = i ? 2 : 3
    fillRect(dc, 5, y, w - 10, cell, r, C.track)
    fillRect(dc, 5, y + cell * (1 - part), w - 10, cell * part, r, hex, d.stale ? 0.5 : 1)
  }
  if (known) {
    const size = (small ? 10.5 : 12) - (soc > 99 ? 1.5 : 0)
    write(dc, soc + "%", 0, (small ? 18 : 19.5) - size * 0.96, w, size, C.ink, "center", "bold", d.stale ? 0.7 : 1)
  }
  if (b && b.charging) {
    const k = small ? 1.3 : 1.45, x = w / 2 - 8 * k, y = (top + h - 5) / 2 - 8 * k
    stroke(dc, shape(BOLT, x, y, k), 3, C.bg)
    fillShape(dc, BOLT, x, y, k, C.ink)
  }
  return dc.getImage()
}

// How long this cut, or this time with power, really is, also over midnight. A plus if the plan ends before it does.
function wholeLength(plan, a, b, isCut) {
  if (isCut) {
    const c = plan.cuts.find(c => c.start <= a && c.end >= b) || { start: a, end: b }
    return span(c.end - c.start) + (c.open ? "+" : "")
  }
  const next = plan.cuts.find(c => c.start >= b), prev = plan.cuts.filter(c => c.end <= a).pop()
  const ms = (next ? next.start : plan.knownUntil) - (prev ? prev.end : a)
  return ms >= DAY ? "24h+" : span(ms) + (next ? "" : "+")
}
const REAL_H = 19
// One day. Yellow: power. Red block: cut, with its length. The flag is now, in the battery's color.
// With real: a thin line under it shows the real power, and below each time how much earlier or later it was.
function dayBar(day, now, w, h, flag, done, real, plan) {
  const live = now >= day.start && now < day.end, top = live ? 17 : 3, low = real ? 8 : 0, dc = canvas(w, top + h + 14 + (real ? REAL_H : 0))
  const x = t => (t - day.start) / (day.end - day.start) * w
  const block = (a, b, isCut) => {
    if (b <= a) return
    const bw = x(b) - x(a) - 1.5, cx = (x(a) + x(b)) / 2, fade = live && b <= now ? 0.45 : 1
    const near = live && Math.abs(cx - x(now)) < (isCut ? 30 : 16)
    fillRect(dc, x(a) + 0.75, top, bw, h, 4, isCut ? C.cutBg : C.on, fade)
    if (near) return
    const long = wholeLength(plan, a, b, isCut), mid = top + h / 2, dark = fade < 1 ? "#2A2411" : C.bolt
    if (isCut) {
      if (bw > 38) write(dc, long, cx - 30, mid - 6, 60, 10, C.cutInk, "center", "semibold", fade)
    } else if (bw > 62) {
      fillShape(dc, BOLT, cx - long.length * 2.8 - 9, mid - 6, 0.75, dark)
      write(dc, long, cx - 24, mid - 6, 60, 10, dark, "center", "bold")
    } else if (bw > 23) {
      const low = h < 20, k = low ? 0.5 : 0.62
      fillShape(dc, BOLT, cx - 8 * k, mid - (low ? 4 : 5) - 8 * k, k, dark)
      write(dc, long.replace(/h (\d+)m/, "h$1"), cx - 20, mid + (low ? -0.5 : 0), 40, low ? 8 : 9, dark, "center", "bold")
    } else if (bw > 16) fillShape(dc, BOLT, cx - 6, mid - 6, 0.75, dark)
  }
  let from = day.start
  for (const c of day.cuts) { block(from, c.start, false); block(c.start, c.end, true); from = c.end }
  block(from, day.end, false)
  if (real) {
    fillRect(dc, 0.75, top + h + 3, w - 1.5, 5, 2.5, C.track)
    for (const [a, b, on] of real) fillRect(dc, x(a) + 0.75, top + h + 3, Math.max(1, x(b) - x(a) - 1.5), 5, 2.5, on ? C.on : C.cut)
  }
  // Only the times when power goes or comes, never midnight. Close ones move apart, so that none is lost.
  const times = day.cuts.flatMap(c => [[c.start, false], [c.end, true]]).filter(([t]) => t > day.start && t < day.end), put = times.map(([t]) => x(t))
  for (let i = 0; i < put.length; i++) put[i] = Math.max(14.5, i ? put[i - 1] + 29 : 0, put[i])
  for (let i = put.length - 1; i >= 0; i--) put[i] = Math.min(put[i], i < put.length - 1 ? put[i + 1] - 29 : w - 14.5)
  times.forEach(([t, toOn], i) => {
    const at = put[i]
    write(dc, clock(t), at - 18, top + h + low + 2, 36, 9.5, toOn ? C.on : C.cut, "center", "semibold")
    const d = real ? shift(real, t, toOn) : null
    if (d) write(dc, d, at - 18, top + h + low + 13, 36, 9.5, C.dim)
  })
  if (live) {
    const n = Math.min(w - 2.5, Math.max(2.5, x(now))), half = done ? 25 : 18, f = Math.min(w - half, Math.max(half, n))
    fillRect(dc, n - 3, 10, 6, top + h - 7, 3, C.bg)
    fillRect(dc, n - 2, 10, 4, top + h - 8, 2, flag)
    fillRect(dc, f - half, 0, 2 * half, 14, 7, flag)
    write(dc, (done ? "✓ " : "") + clock(now), f - half, 1, 2 * half, 10, C.bg, "center", "bold")
  }
  return dc.getImage()
}
function blank(w, h, words) {
  const dc = canvas(w, h + 8)
  fillRect(dc, 0.75, 4, w - 1.5, h, 4, C.track)
  write(dc, words, 0, 4 + h / 2 - 6, w, 10, C.dim)
  return dc.getImage()
}

// Small signs for the cards: from the grid, and out of the battery.
function sign(battery, hex = C.on) {
  const dc = canvas(12, 12)
  if (!battery) fillShape(dc, BOLT, 0, 0, 0.75, hex)
  else {
    fillRect(dc, 3.5, 0.5, 3, 2, 0.5, C.good)
    fillRect(dc, 1.5, 2, 7, 9, 1.8, C.good)
  }
  return dc.getImage()
}

// ---------- layout ----------
function style(t, size, hex, weight) {
  t.font = fonts[weight](size)
  t.textColor = col(hex)
  t.lineLimit = 1
  t.minimumScaleFactor = 0.6
  return t
}
const text = (parent, s, size, hex, weight = "regular") => style(parent.addText(s), size, hex, weight)
function row(parent, spacing = 0) {
  const s = parent.addStack()
  s.layoutHorizontally()
  s.centerAlignContent()
  s.spacing = spacing
  return s
}
// A line that starts at the left edge of its column.
function line(parent, draw) {
  const s = row(parent)
  draw(s)
  s.addSpacer()
}
const lineText = (parent, ...a) => line(parent, s => text(s, ...a))
function picture(parent, img, w, h) {
  const i = parent.addImage(img)
  i.imageSize = new Size(w, h)
}
function column(parent, w) {
  const c = parent.addStack()
  c.layoutVertically()
  c.size = new Size(w, 0)
  return c
}

function powerBlock(parent, p, now, d, w, done) {
  const s = row(parent, 7)
  picture(s, dial(p, now, d), d, d)
  const c = column(s, w)
  lineText(c, p.label + (done ? " ✓" : ""), 12, p.on ? C.on : C.cut, "semibold")
  // iOS keeps this countdown right by itself, also when the widget is not refreshed.
  if (p.to) {
    const t = style(c.addDate(new Date(p.to)), 18, C.ink, "bold")
    t.applyRelativeStyle()
    t.leftAlignText()
  } else lineText(c, p.hero, 17, C.ink, "bold")
  lineText(c, p.sub, 12, C.dim)
}

function batteryBlock(parent, d, b, bw, bh, w, big) {
  const s = row(parent, 7), st = d.station
  picture(s, batteryPicture(d, b, bw, bh), bw, bh)
  const c = column(s, w)
  if (!d.account || !st || st.soc === null) {
    lineText(c, "Battery", 12, C.dim, "semibold")
    return lineText(c, d.account ? "No answer" : "Connect Deye", 12, C.dim)
  }
  if (!b) {
    lineText(c, "Last seen", 12, C.dim, "semibold")
    return lineText(c, clock(st.at), big, C.ink, "bold")
  }
  if (b.charging) {
    const step = 5 * MIN, soon = Math.ceil((b.fullAt - Date.now()) / step) * step
    lineText(c, "Full in", 12, b.ok ? C.good : C.cut, "semibold")
    lineText(c, span(Math.max(step, soon)), big, C.ink, "bold")
    line(c, r => {
      picture(r, sign(false, C.good), 11, 11)
      r.addSpacer(2)
      text(r, "+" + watts(b.charging), 11, C.good, "semibold")
    })
    // When it is full, or how far it gets if a cut comes first.
    if (b.atCut) return lineText(c, `${b.atCut}% by cut`, 11, b.ok ? C.dim : C.cut, "semibold")
    return lineText(c, "at " + clock(Math.ceil(b.fullAt / step) * step), 11, C.dim, "semibold")
  }
  const past = d.past && d.past.v === PAST_V && d.past.ready ? d.past : null
  const use = () => line(c, r => {
    picture(r, sign(false), 11, 11)
    r.addSpacer(2)
    text(r, watts(st.load), 11, C.on, "semibold")
  })
  if (b.full) {
    // Where the last charge started and how long it took, what the home uses now, and what went into the battery.
    const fill = past && past.fill, level = fill && typeof fill.soc === "number" ? Math.round(fill.soc) : null
    const took = fill && span(Math.round(((fill.to || past.at) - fill.from) / (5 * MIN)) * 5 * MIN)
    lineText(c, level !== null ? `${w < 96 ? "From" : "Charged from"} ${level}%` : fill ? "Charged in" : "Battery", 12, b.ok ? C.good : C.cut, "semibold")
    lineText(c, level !== null ? "in " + took : took || "Full", big, C.ink, "bold")
    use()
    if (fill) lineText(c, `+${fill.kwh.toFixed(1)} kWh`, 11, C.good, "semibold")
    return
  }
  lineText(c, b.kwh ? "Battery lasts" : "Battery", 12, b.ok ? C.good : C.cut, "semibold")
  lineText(c, b.kwh ? lasts(b.left) : "Empty", big, C.ink, "bold")
  // Yellow: what the home uses now. Red: how long the grid has been off in this cut, or the last one, and what was used in it.
  use()
  const cut = past ? past.cut : null
  if (!cut) return
  const off = (cut.to || Date.now()) - cut.from, long = off >= 10 * HOUR ? Math.round(off / HOUR) + "h" : span(off)
  // One text, so that it shrinks evenly where the column is narrow.
  lineText(c, `${w < 80 ? long.replace(/h (\d)m/, "h0$1").replace(/h (\d+)m/, "h$1") : long}  ${cut.kwh < 9.95 ? cut.kwh.toFixed(1) : Math.round(cut.kwh)} kWh`, 11, C.cut, "semibold")
}

// Three cards, today, this week and this month: what the grid cost, then kWh from the grid and out of the battery.
// Money and kWh of today, this week and this month, and the difference to the same time before. Tall: with two bars, now and before.
function energyCards(parent, past, now, full, h, tall) {
  const s = row(parent, 8), w = Math.floor((full - 16) / 3), fine = v => (v < 99.95 ? v.toFixed(1) : String(Math.round(v)))
  const was = before(past, now), money = kwh => Math.round(kwh * PRICE)
  periods(now).forEach(([name, first], n) => {
    const used = energy(past, first, now), c = s.addStack(), pad = h < 84 ? 4 : tall ? 8 : 7, [old, oldName] = was[n]
    const diff = old === null ? null : money(used[0]) - money(old), hex = !diff ? C.dim : diff > 0 ? C.cut : C.good
    const words = diff === null ? "–" : diff ? `${diff > 0 ? "+" : "−"}${Math.abs(diff)} ₴` : "Same"
    c.layoutVertically()
    c.size = new Size(w, h)
    c.backgroundColor = col(C.card)
    c.cornerRadius = 13
    c.setPadding(pad, 9, pad, 9)
    lineText(c, name, 11.5, C.dim, "semibold")
    line(c, r => {
      text(r, String(money(used[0])), 20, C.ink, "bold")
      r.addSpacer(3)
      text(r, "₴", 13, C.on, "bold")
    })
    if (h >= 84) c.addSpacer(3)
    used.forEach((kwh, i) => {
      const r = row(c)
      picture(r, sign(i === 1), 12, 12)
      r.addSpacer(2)
      text(r, fine(kwh), 12, C.ink, "semibold")
      r.addSpacer()
      if (!tall && !i && diff !== null) text(r, words, h < 84 ? 9.5 : 12, hex, "bold")
    })
    if (!tall) return
    c.addSpacer()
    lineText(c, words, 15, hex, "bold")
    lineText(c, "vs " + oldName, 10.5, C.dim)
    c.addSpacer(4)
    const bw = w - 18, dc = canvas(bw, 11), top = Math.max(used[0], old || 0, 0.01)
    fillRect(dc, 0, 0, Math.max(4, bw * used[0] / top), 4, 2, C.on)
    if (old !== null) fillRect(dc, 0, 6.5, Math.max(4, bw * old / top), 4, 2, C.dim, 0.55)
    picture(c, dc.getImage(), bw, 11)
  })
}

// A tap anywhere refreshes the widget in place (Scriptable 1.8 and later). If that is not possible,
// the tap opens the app, which then shows this size with fresh data.
function buildWidget(family, d, now) {
  const root = new ListWidget()
  // Each tap changes how the parts are nested, so that iOS fades the whole widget, also when no value changed.
  let outer = root
  if (d.flip) {
    outer = root.addStack()
    outer.layoutVertically()
  }
  const w = outer.addStack()
  root.setPadding(0, 0, 0, 0)
  root.url = `scriptable:///run/${encodeURIComponent(Script.name())}?show=${family}`
  w.layoutVertically()
  fillWidget(root, w, family, d, now)
  w.backgroundColor = col(C.bg, 0.01) // not seen, but makes the gaps tappable too
  if (w.setAction) w.setAction("Refresh", { id: "refresh" })
  return root
}
function fillWidget(root, w, family, d, now) {
  const st = d.station
  root.backgroundColor = col(C.bg)
  w.setPadding(14, 16, 14, 16)
  const p = powerState(d.schedule, d.stale ? null : st, now), past = d.account && d.past && d.past.v === PAST_V ? d.past : null
  const b = d.account && !d.stale ? batteryState(st, d.account, p, now, past) : null
  root.refreshAfterDate = new Date(Math.min(now + REFRESH_MIN * MIN, Math.max(now + MIN, p.to || Infinity)))

  // Room between the paddings: iPhone SE and mini, the middle sizes, Plus and Max.
  const size = Device.screenSize(), sw = Math.min(size.width, size.height), narrow = sw <= 375
  if (family === "small") {
    const room = narrow ? 114 : 124
    line(w, r => powerBlock(r, p, now, 38, room - 45, d.done))
    w.addSpacer()
    line(w, r => batteryBlock(r, d, b, 32, narrow ? 58 : 62, room - 39, narrow ? 17 : 19))
    return
  }
  const full = narrow ? 286 : sw >= 440 && sw < 600 ? 344 : sw >= 428 && sw < 600 ? 330 : 304
  const D = narrow ? 52 : 56, B = narrow ? 36 : 40, words = full - D - B - 14
  const top = row(w)
  powerBlock(top, p, now, D, Math.floor(words * 0.5), d.done && !(d.schedule && d.schedule.days.some(x => x.known && now >= x.start && now < x.end)))
  top.addSpacer()
  batteryBlock(top, d, b, B, narrow ? 60 : 66, Math.floor(words * 0.47), narrow ? 18 : 20)
  w.addSpacer()

  const days = d.schedule ? d.schedule.days : [], today = days.find(x => now >= x.start && now < x.end)
  const flag = b ? (b.ok ? C.good : C.cut) : C.ink, h = narrow ? 18 : 22
  const bar = (day, words) => {
    const real = family === "large" && day && day === today && past && past.ready ? realDay(past, day, now) : null
    if (day && day.known) picture(w, dayBar(day, now, full, h, flag, d.done, real, d.schedule), full, (day === today ? 17 : 3) + h + 14 + (real ? REAL_H : 0))
    else picture(w, blank(full, h, day && day.status === "EmergencyShutdowns" ? "schedule suspended" : words), full, h + 8)
  }
  if (family === "medium") return bar(today, "no schedule yet")

  // Until tomorrow is published, the comparison has its room.
  const tomorrow = days.find(x => x.start > now), open = !tomorrow || !tomorrow.known, low = narrow ? 75 : 84
  if (past && past.ready) energyCards(w, past, now, full, !open ? low : narrow ? 133 : sw >= 428 ? 150 : 140, open)
  else picture(w, blank(full, low - 8, past ? "Reading your past month" : d.account ? "No past days yet" : "Connect Deye to see past days"), full, low)
  w.addSpacer()
  const head = row(w)
  text(head, "Today", 13, C.ink, "semibold")
  head.addSpacer()
  if (open && d.schedule) text(head, tomorrow && tomorrow.status === "EmergencyShutdowns" ? "Tomorrow suspended" : "Tomorrow not published yet", 11, C.dim)
  bar(today, "no schedule yet")
  if (open) return
  w.addSpacer(5)
  lineText(w, "Tomorrow", 13, C.ink, "semibold")
  bar(tomorrow, "")
}

// ---------- data for one run ----------
async function loadData() {
  const cache = readCache(), saved = readAccount(), now = Date.now()
  const account = saved && saved.deviceSn ? saved : null
  const deye = async () => {
    const st = await fetchInverter(account) // first alone, so that at most one login happens
    cache.station = st
    cache.past = await readPast(account, cache.past, p => { cache.past = p; writeCache(cache) }).catch(e => { console.warn("Past days: " + e.message); return cache.past })
    if (cache.past && cache.past.ready && st.gridOn !== null && st.at - cache.past.at < 20 * MIN) addSample(cache.past, st)
  }
  // A tap runs the script twice, for the tap and for the new picture. The second run uses what the first one read.
  const run = cache.run || {}, tapped = config.runsInWidget && !!args.widgetAction
  const reuse = config.runsInWidget && now >= run.at && now - run.at < 20000 && (!tapped || run.ok)
  let ok = !reuse || run.ok
  if (!reuse) await Promise.all([
    fetchSchedule().then(s => { cache.schedule = s }).catch(e => { ok = false; console.warn("Schedule: " + e.message) }),
    account ? deye().catch(e => { ok = false; console.warn("Deye: " + e.message) }) : null,
  ])
  const flip = tapped ? !run.flip : !!run.flip, tap = tapped || (reuse && !!run.tap)
  if (!reuse || tapped) {
    cache.run = { at: reuse ? run.at : Date.now(), ok, tap, flip }
    writeCache(cache)
  }
  const station = account ? cache.station || null : null, stale = !!station && now - station.at > 45 * MIN
  return {
    account, station, past: cache.past || null,
    stale, flip, done: tap && ok && !stale,
    schedule: cache.schedule ? parseSchedule(cache.schedule) : null,
  }
}

// ---------- setup, only inside the app ----------
async function say(title, message) {
  const a = new Alert()
  a.title = title
  a.message = message
  a.addAction("OK")
  await a.present()
}

// The guided setup: a page inside Scriptable. What is typed there goes to this script only, never to a web site.
const SETUP_PAGE = "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><style>*{box-sizing:border-box;margin:0}\nhtml{background:#10161F;-webkit-text-size-adjust:100%}\nbody{font:16px/1.4 -apple-system,system-ui,sans-serif;background:#10161F;color:#F4F6FA;-webkit-tap-highlight-color:transparent}\n.page{min-height:100vh;min-height:100dvh;max-width:460px;margin:0 auto;padding:calc(env(safe-area-inset-top) + 18px) 24px calc(env(safe-area-inset-bottom) + 22px);display:flex;flex-direction:column}\n.bar{display:flex;gap:4px;margin-bottom:26px;flex:none}\n.bar i{flex:1;height:26px;border-radius:6px;background:#2A3443;display:grid;place-items:center}\n.bar i.done{background:#FFD166}\n.bar i.here{box-shadow:inset 0 0 0 2px #FFD166}\nh2{font:700 29px/1.15 ui-rounded,-apple-system,system-ui;letter-spacing:-.2px;margin-bottom:8px}\n.lead{color:#9AA7B8;margin-bottom:22px}\n.gap{height:14px}.push{flex:1;min-height:16px}\n.card{background:#1A2431;border-radius:18px;padding:4px 16px}\n.card+.card{margin-top:12px}\n.step{display:flex;gap:13px;padding:14px 0;align-items:flex-start}\n.step+.step,.row+.row,.field+.field{border-top:1px solid #2A3443}\n.step>b{flex:none;width:24px;height:24px;border-radius:50%;background:#2A3443;display:grid;place-items:center;font-size:13px}\n.step>span{flex:1;color:#C3CCD8}.step strong{color:#fff;font-weight:600}\n.step small{display:block;font-size:14px;color:#9AA7B8;margin-top:2px}.step.later{opacity:.45}\n.tick{flex:none;width:24px;height:24px;border-radius:50%;background:#5BD68A;display:grid!important;place-items:center}\n.step>.tick{flex:none}\n.row{display:flex;align-items:center;gap:12px;padding:14px 0}\n.row em{font-style:normal;color:#9AA7B8;margin-left:auto;text-align:right}\na,.link{color:#FFD166;font-weight:600;text-underline-offset:3px}\n.link{border:0;background:none;font:600 15px -apple-system,system-ui;padding:12px 0;min-height:44px;text-align:left;cursor:pointer;display:inline-flex;align-items:center;flex:none}\n.field{display:flex;align-items:center;min-height:48px}\n.field label{width:112px;color:#9AA7B8;flex:none}\n.field input{flex:1;min-width:0;background:none;border:0;border-radius:0;color:#F4F6FA;font:inherit;outline:0;height:46px}\n.field:focus-within label{color:#FFD166}\n.go,.small{border:0;cursor:pointer;font:600 17px -apple-system,system-ui;background:#FFD166;color:#2A2106;text-decoration:none;display:flex;align-items:center;justify-content:center}\n.go{width:100%;height:52px;border-radius:16px;flex:none}\n.small{font-size:15px;height:42px;border-radius:11px;padding:0 18px;margin:11px 8px 2px 0;display:inline-flex}\n.small.soft,.field .small{background:#2A3443;color:#F4F6FA}.field .small{height:34px;margin:0;padding:0 13px;font-size:14px;flex:none}\n.go:disabled{background:#2A3443;color:#748092;cursor:default}\n.status{display:flex;align-items:center;gap:11px;margin-top:14px;padding:13px 16px;border-radius:14px;background:#1A2431;color:#9AA7B8}\n.status.bad{background:#4B2A30;color:#FFC2B9}\n.dot{flex:none;width:10px;height:10px;border-radius:50%;background:#FFD166;animation:p 1.4s infinite}\n@keyframes p{50%{opacity:.25}}\n@media(prefers-reduced-motion:reduce){.dot{animation:none}}\nbutton:focus-visible,a:focus-visible{outline:2px solid #fff;outline-offset:2px}\n.pic{display:block;width:100%;height:auto;border-radius:10px;margin-top:10px;background:#fff}\n.back{border:0;background:none;color:#9AA7B8;font:15px -apple-system,system-ui;height:44px;margin:-14px 0 2px -8px;padding:0 8px;align-self:flex-start;cursor:pointer;flex:none}\n.sheet{margin-top:10px;border-radius:12px;background:#2A3443;padding:0 14px;font-size:15px}\n.sheet div{display:flex;justify-content:space-between;gap:12px;padding:10px 0;color:#fff}.sheet div+div{border-top:1px solid #3A4656}\n.sheet em{font-style:normal;color:#FFD166;font-weight:600;text-align:right}.sheet .dim em{color:#9AA7B8;font-weight:400}\n.more{margin:6px 0 0;padding-left:18px;font-size:14px;color:#9AA7B8}.more li{padding:3px 0}\n.lead a{font-weight:600}\n.pic+small{margin-top:8px!important}\n</style></head><body><div class=\"page\" id=\"p\">Starting…</div><script>\nwindow.onerror = m => { document.querySelector(\"#p\").textContent = \"SvitloVibe could not start: \" + m }\nwindow.svitlo = (() => {\nconst $ = s => document.querySelector(s), BOLT = \"M9 0 L1.5 9 H6 L5 16 L13 6.5 H8 Z\"\nconst bolt = (c, k) => `<svg width=\"${k}\" height=\"${k}\" viewBox=\"0 0 14 16\" aria-hidden=\"true\"><path d=\"${BOLT}\" fill=\"${c}\"/></svg>`\nconst tick = `<span class=\"tick\"><svg width=\"12\" height=\"12\" viewBox=\"0 0 12 12\" aria-hidden=\"true\"><path d=\"M2 6.5 4.8 9 10 3.200\" fill=\"none\" stroke=\"#10161F\" stroke-width=\"2.200\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg></span>`\nconst bar = (at, all) => `<div class=\"bar\" role=\"img\" aria-label=\"Step ${Math.min(at + 1, all)} of ${all}\">${Array.from({ length: all }, (_, n) => `<i class=\"${n < at ? \"done\" : n === at ? \"here\" : \"\"}\">${n < at ? bolt(\"#2A2106\", 13) : \"\"}</i>`).join(\"\")}</div>`\nconst esc = s => String(s).replace(/[&<>\"]/g, c => ({ \"&\": \"&amp;\", \"<\": \"&lt;\", \">\": \"&gt;\", '\"': \"&quot;\" })[c])\nconst list = a => `<div class=\"card\">${a.map((x, i) => `<div class=\"step\"><b>${i + 1}</b><span>${x}</span></div>`).join(\"\")}</div>`\nconst head = (title, lead) => `<h2>${title}</h2>` + (lead ? `<p class=\"lead\">${lead}</p>` : `<div class=\"gap\"></div>`)\n\n// The first screen is in the page already. After that the script calls show(state), and waits in next(). Each tap goes back to it as {do: ...}.\nlet S = {}, waiting = null\nconst queue = [], typed = {}\nconst send = a => { if (waiting) { const w = waiting; waiting = null; w(JSON.stringify(a)) } else queue.push(a) }\nfunction next(done) { if (queue.length) done(JSON.stringify(queue.shift())); else waiting = done }\nconst field = (k, label, type, more = \"\") => `<div class=\"field\"><label for=\"${k}\">${label}</label><input id=\"${k}\" type=\"${type}\" autocomplete=\"off\" autocapitalize=\"off\" autocorrect=\"off\" spellcheck=\"false\" value=\"${esc(typed[k] || \"\")}\" ${more}>${type !== \"email\" && k !== \"password\" && k !== \"size\" && k !== \"price\" && !typed[k] ? `<button class=\"small\" data-do=\"paste\" data-k=\"${k}\">Paste</button>` : \"\"}</div>`\nconst pic = (n, w, h, alt) => `<img class=\"pic\" src=\"https://rickglobal95.github.io/SvitloVibe/pictures/deye-${n}.png\" width=\"${w}\" height=\"${h}\" alt=\"${alt}\">`\nconst back = `<button class=\"back\" data-do=\"back\">Back</button>`\nconst bad = () => S.error ? `<div class=\"status bad\" role=\"alert\"><span>${esc(S.error)}</span></div>` : \"\"\nconst views = {\n  create: () => head(\"Let the widget read your battery\", \"Deye gives you two keys for that, on its developer site. You create them once.\") +\n    (S.old ? `<button class=\"go\" data-do=\"old\">Use the Deye login on this iPhone</button><p class=\"lead\" style=\"margin:18px 0 14px\">Or create new keys:</p>` : \"\") + list([\n      `Open <a href=\"https://developer.deyecloud.com\">Deye's developer site</a> and tap <strong>Sign In</strong><small>Use the same email and password as in the Deye Cloud app.</small>`,\n      `Come back here and open the <a href=\"https://developer.deyecloud.com/app\">Application page</a><small>To come back, tap Scriptable in the top left corner. Your account and data center are filled in already. Company name can stay empty.</small>`,\n      `Under <strong>Access Control</strong>, turn on all three${pic(\"access\", 630, 296, \"Station Monitoring, Device Monitoring and Comission Control are turned on\")}`,\n      `Tap <strong>Use account email</strong>, then <strong>Send Code</strong>${pic(\"email\", 630, 258, \"Use account email stands under the Send Code button\")}`,\n      `Type the 6-digit code that Deye sends to your email${pic(\"code\", 630, 136, \"The Verification Code field\")}<small>Nothing there? Look in the spam folder.</small>`,\n      `Read and tick the last three boxes${pic(\"boxes\", 506, 212, \"The three boxes about Deye's terms\")}<small>The box above them, for product news, is optional.</small>`,\n      \"Tap <strong>Create Application</strong>, then come back here\"]) +\n    bad() +\n    `<div class=\"gap\"></div><div class=\"push\"></div><button class=\"go\" data-do=\"created\">I created it</button>`,\n  keys: () => back + head(\"Copy your two keys\", `They're now on the <a href=\"https://developer.deyecloud.com/app\">Application page</a>, under Application Credentials.`) + list([\n      `Tap the copy button next to <strong>App ID</strong>${pic(\"keys\", 630, 276, \"The copy buttons stand next to App ID and App Secret\")}`,\n      \"Come back here and tap the first <strong>Paste</strong><small>If iPhone asks, allow pasting.</small>\",\n      \"Do the same with <strong>App Secret</strong><small>Don't tap Update Secret. It would replace the key.</small>\"]) +\n    `<div class=\"card\">${field(\"id\", \"App ID\", \"text\")}${field(\"secret\", \"App Secret\", \"password\")}</div>` + bad() +\n    `<div class=\"gap\"></div><div class=\"push\"></div><button class=\"go\" data-do=\"keys\" data-need=\"id secret\">Next</button>`,\n  login: () => back + head(\"Sign in to Deye\", \"The same email and password as in the Deye Cloud app. They're kept only on this iPhone and go only to Deye.\") +\n    `<div class=\"card\">${field(\"user\", \"Email\", \"email\")}${field(\"password\", \"Password\", \"password\")}</div>` + bad() +\n    `<div class=\"gap\"></div><div class=\"push\"></div><button class=\"go\" data-do=\"login\" data-need=\"user password\" ${S.busy ? \"disabled\" : \"\"}>${S.busy ? \"Connecting…\" : \"Connect\"}</button>`,\n  size: () => head(\"Your battery's size\", \"Deye didn't tell. It's on the battery's label.\") +\n    `<div class=\"card\">${field(\"size\", \"kWh\", \"text\", `inputmode=\"decimal\" placeholder=\"5.1\"`)}</div>` + bad() +\n    `<div class=\"push\"></div><button class=\"go\" data-do=\"size\" data-need=\"size\">Next</button>`,\n  price: () => head(\"Your electricity price\", `Deye is connected. Your battery: ${S.kwh} kWh.`) +\n    `<p class=\"lead\" style=\"margin:0 0 14px\">The widget counts what your home spends. Type the price of 1 kWh from your bill, if it isn't ${esc(S.price)} ₴.</p>` +\n    `<div class=\"card\">${field(\"price\", \"₴ for 1 kWh\", \"text\", `inputmode=\"decimal\" placeholder=\"4.32\"`)}</div>` + bad() +\n    `<p class=\"lead\" style=\"margin:14px 0 0\">To change it later, open SvitloVibe in Scriptable and tap Price.</p>` +\n    `<div class=\"gap\"></div><div class=\"push\"></div><button class=\"go\" data-do=\"price\" data-need=\"price\">Next</button>`,\n  widget: () => head(\"Add the widget\", \"The last step, on your Home Screen.\") + list([\n      \"Go to your Home Screen, then press and hold an empty spot until the icons shake\",\n      \"Tap <strong>Edit</strong> in the top left corner, then <strong>Add Widget</strong>\",\n      \"Search for <strong>Scriptable</strong> and tap it\",\n      \"Swipe to choose a size, then tap <strong>Add Widget</strong><small>Small: the next cut and your battery. Medium: also today's timeline. Large: also tomorrow and your energy use.</small>\",\n      `Press and hold the new widget, then tap <strong>Edit Widget</strong><small>Set it like this:</small><div class=\"sheet\"><div>Script<em>${esc(S.script)}</em></div><div>When Interacting<em>Run Script</em></div><div class=\"dim\">Parameter<em>leave empty</em></div></div>`,\n      \"Tap outside that window, wait until the widget appears, then come back here\"]) + `<div class=\"status\"><span class=\"dot\"></span>Waiting for your widget</div>`,\n  done: () => head(\"All set\", \"You can close this page.\") + `<div class=\"card\"><div class=\"row\">${tick}${esc(S.place)}<em>group ${esc(S.group)}</em></div>` +\n    `<div class=\"row\">${tick}Deye<em>${S.kwh} kWh, now ${S.soc}%</em></div><div class=\"row\">${tick}Price<em>${esc(S.price)} ₴ for 1 kWh</em></div><div class=\"row\">${tick}Widget<em>running</em></div></div>` +\n    `<div class=\"card\"><div class=\"row\">Tap the widget to refresh it</div><div class=\"row\">New versions arrive by themselves</div></div>`,\n}\nlet timer = 0\nfunction check() { const b = $(\"[data-need]\"); if (b && !S.busy) b.disabled = !b.dataset.need.split(\" \").every(k => (typed[k] || \"\").trim()) }\nfunction show(s) {\n  const other = s.stage !== S.stage\n  S = s\n  if (s.typed) Object.assign(typed, s.typed)\n  if (typed.price === undefined) typed.price = String(s.price)\n  if (s.stage === \"price\" || s.stage === \"widget\") typed.password = typed.secret = \"\"\n  $(\"#p\").innerHTML = bar(s.at, s.all) + views[s.stage]()\n  check()\n  if (other) scrollTo(0, 0)\n  wait()\n}\n// On the widget's page: ask every moment whether the widget has run, with no new drawing.\nfunction wait() { clearTimeout(timer); if (S.stage === \"widget\") timer = setTimeout(() => send({ do: \"look\" }), 1500) }\n// With no internet a picture cannot load. The words say the same.\ndocument.addEventListener(\"error\", e => { if (e.target.tagName === \"IMG\") e.target.remove() }, true)\ndocument.addEventListener(\"input\", e => { typed[e.target.id] = e.target.value; check() })\ndocument.addEventListener(\"click\", e => {\n  const a = e.target.closest(\"a,button\")\n  if (!a || a.disabled) return\n  if (a.href) { e.preventDefault(); return send({ do: \"open\", url: a.getAttribute(\"href\") }) }\n  send({ ...typed, do: a.dataset.do, k: a.dataset.k })\n})\nshow(__STATE__)\nreturn { show, next, wait }\n})()\n</script></body></html>\n"
const ranPath = fm.joinPath(fm.libraryDirectory(), "svitlo-widget-ran")
const isSetUp = () => fm.fileExists(ranPath) && !!(readAccount() || {}).deviceSn

// Signs in, finds the inverter and keeps the login. Returns the first reading.
async function connect(a) {
  await deyeLogin(a)
  const stations = (await deyeRead(a, "/station/list", { page: 1, size: 50 })).stationList || []
  if (!stations.length) throw new Error("This Deye account has no station.")
  let inverter = null
  for (const s of stations) {
    const devices = (await deyeRead(a, "/station/device", { page: 1, size: 50, stationIds: [s.id] })).deviceListItems || []
    inverter = devices.find(d => d.deviceType === "INVERTER")
    if (inverter) break
  }
  if (!inverter) throw new Error("There is no inverter in this Deye account.")
  a.deviceSn = inverter.deviceSn
  const st = await fetchInverter(a)
  a.batteryKwh = st.kwh || a.batteryKwh || null
  if (a.reserve === undefined) a.reserve = STOPS_AT
  return st
}
async function setup() {
  const all = YASNO_REGION === 3 ? 10 : 9, w = new WebView()
  const at = { create: all - 5, keys: all - 4, login: all - 3, size: all - 3, price: all - 2, widget: all - 1, done: all }
  const S = { all, place: YASNO_REGION === 3 ? "Dnipro and region" : "Kyiv", group: QUEUE, script: Script.name(), old: Keychain.contains(OLD_KEY), price: PRICE }
  const saved = readAccount()
  let a = saved || {}, st = null
  S.stage = !a.deviceSn ? "create" : fm.fileExists(pricePath) ? "widget" : "price"
  S.kwh = a.batteryKwh
  const known = reading => { st = reading; S.soc = st.soc; S.kwh = a.batteryKwh; S.stage = S.kwh ? "price" : "size"; if (S.kwh) writeAccount(a) }
  const state = more => JSON.stringify({ ...S, at: at[S.stage], ...more }).replace(/</g, "\\u003c")
  const draw = more => w.evaluateJavaScript(`svitlo.show(${state(more)}); 0`)
  // A problem with the page comes back as {problem}. It is told after the page is closed: an alert cannot show over it.
  const listen = () => w.evaluateJavaScript("svitlo.next(completion)", true).catch(e => ({ problem: e }))
  await w.loadHTML(SETUP_PAGE.replace("__STATE__", () => state()))
  let tap = listen() // before the page is presented, so that Scriptable never has to do both at once
  const closed = w.present(true).then(() => null)
  for (;; tap = listen()) {
    const answer = await Promise.race([closed, tap])
    if (!answer) return
    if (answer.problem) { await closed; throw answer.problem }
    const t = typeof answer === "string" ? JSON.parse(answer) : answer
    S.error = null
    let more = {}
    try {
      if (t.do === "open") { if (/^https:\/\/developer\.deyecloud\.com(\/|$)/.test(t.url)) Safari.open(t.url); continue }
      else if (t.do === "paste") more = { typed: { [t.k]: (Pasteboard.pasteString() || "").trim() } }
      else if (t.do === "back") S.stage = S.stage === "login" ? "keys" : "create"
      else if (t.do === "created") S.stage = "keys"
      else if (t.do === "keys") S.stage = "login"
      else if (t.do === "old") { a = JSON.parse(Keychain.get(OLD_KEY)); known(await connect(a)) }
      else if (t.do === "login") {
        await draw({ busy: true })
        a = { appId: t.id.trim(), appSecret: t.secret.trim(), user: t.user.trim(), passwordHash: sha256(t.password) }
        known(await connect(a))
      } else if (t.do === "size") {
        const n = Number(String(t.size).replace(",", "."))
        if (!(n > 0.1 && n < 200)) throw new Error("Type the size in kWh, like 5.1.")
        a.batteryKwh = n
        known(st)
      } else if (t.do === "price") {
        setPrice(t.price)
        S.price = PRICE
        S.stage = "widget"
      } else if (t.do === "look" && S.stage === "widget" && fm.fileExists(ranPath)) {
        if (S.soc === undefined) S.soc = await fetchInverter(a).then(x => x.soc).catch(() => "–")
        S.stage = "done"
      } else if (t.do === "look") { await w.evaluateJavaScript("svitlo.wait(); 0"); continue }
    } catch (e) { S.error = e.rejected ? "Deye didn't accept this. Check the keys, email and password." : e.message }
    await draw(more)
  }
}
async function deyeRead(a, path, body) {
  const j = await deyePost(path, body, a.token)
  if (!j || !j.success) throw new Error((j && j.msg) || "Deye did not answer")
  return j
}

// Opened by a tap on the widget: no menu, only the fresh widget.
const tappedSize = () => config.runsInApp && ["small", "medium", "large"].find(x => x === (args.queryParameters || {}).show)
async function present(family) {
  const w = buildWidget(family, await loadData(), Date.now())
  await (family === "small" ? w.presentSmall() : family === "medium" ? w.presentMedium() : w.presentLarge())
}
// Puts the newest version where the starter script keeps it, so that the widget runs it from its next refresh.
async function update() {
  const a = new Alert(), at = name => fm.joinPath(fm.libraryDirectory(), name), path = at("svitlo-code.js")
  a.addAction("OK")
  try {
    const r = new Request(`${SITE}widget.js?t=${Date.now()}`)
    r.timeoutInterval = 15
    const code = await r.loadString()
    if (r.response.statusCode !== 200 || !code.trimEnd().endsWith("// END OF SV" + "ITLO")) throw new Error("not whole")
    const same = fm.fileExists(path) && fm.readString(path) === code
    fm.writeString(path, code)
    fm.writeString(at("svitlo-code-time"), String(Date.now()))
    a.title = same ? "You have the newest version" : "Updated"
    a.message = "Tap the widget on your Home Screen to refresh it."
  } catch (e) {
    a.title = "Could not update"
    a.message = "Check the internet and try again."
  }
  await a.present()
}
async function askPrice() {
  let typed = String(PRICE), title = "Price of 1 kWh"
  for (;;) {
    const a = new Alert()
    a.title = title
    a.message = "In ₴, from your electricity bill."
    a.addTextField("4.32", typed).setDecimalPadKeyboard()
    a.addAction("Save")
    a.addCancelAction("Cancel")
    if (await a.present() === -1) return
    typed = a.textFieldValue(0)
    try { return setPrice(typed) } catch (e) { title = e.message }
  }
}
async function menu() {
  for (;;) {
    const m = new Alert(), items = [["Small", "small"], ["Medium", "medium"], ["Large", "large"], ["Update", "update"], [`Price: ${PRICE} ₴`, "price"], ["Set up again", "setup"], ["Forget the Deye login", "forget"]]
    m.title = "SvitloVibe"
    m.message = `${YASNO_REGION === 3 ? "Dnipro and region" : "Kyiv"}, group ${QUEUE}`
    items.forEach(([label]) => m.addAction(label))
    m.addCancelAction("Close")
    const i = await m.present() // a sheet has no visible Close on new iPhones
    if (i === -1) return
    const what = items[i][1]
    if (what === "update") { await update(); continue }
    if (what === "price") { await askPrice(); continue }
    if (what === "setup" || what === "forget") {
      if (Keychain.contains(KEY)) Keychain.remove(KEY)
      for (const p of [ranPath, cachePath]) if (fm.fileExists(p)) fm.remove(p)
      if (what === "setup") await setup()
      return
    }
    await present(what)
  }
}

// Scriptable has no hashing of its own, and Deye wants the password as SHA-256.
function sha256(str) {
  const bytes = Array.from(unescape(encodeURIComponent(str)), c => c.charCodeAt(0))
  const K = [], H = []
  const frac = x => ((x - Math.floor(x)) * 4294967296) | 0
  for (let n = 2; K.length < 64; n++) {
    let prime = true
    for (let i = 2; i * i <= n; i++) if (n % i === 0) { prime = false; break }
    if (!prime) continue
    if (H.length < 8) H.push(frac(Math.sqrt(n)))
    K.push(frac(Math.cbrt(n)))
  }
  const bits = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bits / 2 ** (8 * i)) & 255)
  const rot = (x, n) => (x >>> n) | (x << (32 - n))
  for (let o = 0; o < bytes.length; o += 64) {
    const w = []
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3]
      else {
        const a = w[i - 15], b = w[i - 2]
        w[i] = (w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))) | 0
      }
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
    }
    ;[a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0 })
  }
  return H.map(v => (v >>> 0).toString(16).padStart(8, "0")).join("")
}

// ---------- run ----------
if (config.runsInWidget) {
  Script.setWidget(buildWidget(config.widgetFamily || "medium", await loadData(), Date.now()))
  fm.writeString(ranPath, String(Date.now()))
} else if (tappedSize()) await present(tappedSize())
else if (isSetUp()) await menu()
else await setup()
Script.complete()
// END OF SVITLO
