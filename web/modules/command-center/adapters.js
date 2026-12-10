// Command Center data boundary.
//
// The view only consumes the normalized shape returned by loadCommandCenter().
// Replace a mock adapter below when a private API becomes available; no layout
// code needs to change. Existing Supabase data is always preferred and every
// adapter fails soft so one unavailable source cannot blank the dashboard.

const MOCK = {
  marketplace: {
    source: "mock",
    items: [
      { title: "Tradera-bevakningar", meta: "3 objekt slutar idag", level: "opportunity" },
      { title: "Paket & leveranser", meta: "Ingen verifierad datakälla", level: "neutral" },
    ],
  },
  veteran: {
    source: "mock",
    items: [
      { title: "Veteranprojekt", meta: "Nästa milstolpe saknar datakälla", level: "neutral" },
      { title: "Dokument & sponsorer", meta: "Adapter redo för Drive eller Notion", level: "neutral" },
    ],
  },
  aiInbox: {
    source: "derived",
    items: [
      { title: "Koppla privata datakällor", meta: "Marketplace och Veteran visar mockdata", level: "monitor" },
    ],
  },
};

function localDateIso(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function currentDateLabel(date = new Date()) {
  const label = new Intl.DateTimeFormat("sv-SE", {
    weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Stockholm",
  }).format(date);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function isRecentCalendarSync(timestamp, now = Date.now()) {
  const syncedAt = Date.parse(timestamp || "");
  if (!Number.isFinite(syncedAt)) return false;
  const age = now - syncedAt;
  return age >= -5 * 60 * 1000 && age <= 45 * 60 * 1000;
}

async function stockholmWeather() {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: "59.3293",
    longitude: "18.0686",
    current: "temperature_2m,weather_code,cloud_cover,precipitation",
    daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
    timezone: "Europe/Stockholm",
    forecast_days: "1",
  });
  const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error(`Weather HTTP ${response.status}`);
  const data = await response.json();
  return {
    source: "Open-Meteo",
    temperature: data.current?.temperature_2m,
    code: data.current?.weather_code ?? data.daily?.weather_code?.[0],
    cloudCover: data.current?.cloud_cover,
    precipitation: data.current?.precipitation,
    high: data.daily?.temperature_2m_max?.[0],
    low: data.daily?.temperature_2m_min?.[0],
    rainRisk: data.daily?.precipitation_probability_max?.[0],
  };
}

async function latestBrief(ctx) {
  const { data, error } = await ctx.supabase
    .from("briefing_snapshots")
    .select("payload, payload_encrypted, for_date, created_at")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  let payload = data.payload;
  if (!payload && data.payload_encrypted) payload = await ctx.decryptPayload(data.payload_encrypted);
  return payload ? { ...payload, createdAt: data.created_at, forDate: data.for_date } : null;
}

async function openTodos(ctx) {
  const { data, error } = await ctx.supabase
    .from("todos")
    .select("id, text, needs_claude, claude_status, created_at")
    .eq("done", false)
    .not("status", "in", "(ide,forslag)")
    .order("created_at", { ascending: true })
    .limit(6);
  return error ? [] : (data || []);
}

async function portfolio(ctx) {
  const { data, error } = await ctx.supabase.from("portfolio").select("data").limit(1).maybeSingle();
  if (error || !data?.data) return null;
  const doc = data.data;
  return {
    stocks: doc.stocks || [],
    funds: doc.funds || [],
    watchlist: doc.watchlist || [],
    alerts: doc.priceAlerts || {},
  };
}

async function expedition(ctx) {
  const { data, error } = await ctx.supabase.from("sarek_packlist").select("data, updated_at").limit(1).maybeSingle();
  if (error || !data?.data) return null;
  const items = Array.isArray(data.data) ? data.data : (data.data.items || []);
  const packed = items.filter((item) => item.packed || item.done || item.checked || item.owned).length;
  return { packed, total: items.length, updatedAt: data.updated_at };
}

async function calendarFeeds(ctx) {
  const { data, error } = await ctx.supabase
    .from("calendar_snapshots")
    .select("payload_encrypted, created_at")
    .maybeSingle();
  if (error || !data?.payload_encrypted) return { events: [], state: "unavailable" };
  const payload = await ctx.decryptPayload(data.payload_encrypted);
  if (!Array.isArray(payload?.events)) {
    return { events: [], state: "locked", syncedAt: data.created_at };
  }
  const events = payload.events.map((event) => {
      const time = event.all_day ? null : new Intl.DateTimeFormat("sv-SE", {
        hour: "2-digit", minute: "2-digit", timeZone: "Europe/Stockholm",
      }).format(new Date(event.start_at));
      return {
        uid: `mac:${event.external_id}`,
        title: event.title,
        meta: [time, event.location, event.calendar_name].filter(Boolean).join(" · "),
        start: event.start_date,
        end: event.end_date,
        kind: event.all_day || event.end_date !== event.start_date ? "span" : "calendar",
        calendar: event.calendar_name,
        color: event.color,
        source: "mac",
      };
    }).filter((event) => event?.title && event?.start && event?.end);
  return { events, state: "ready", syncedAt: data.created_at };
}

async function statusHistory(ctx) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await ctx.supabase
    .from("service_status_checks")
    .select("service_key, name, category, priority, level, verified, text, method, response_ms, checked_at, details")
    .gte("checked_at", since)
    .order("checked_at", { ascending: false })
    .limit(500);
  return error ? [] : (data || []);
}

function attentionItems(brief, todos) {
  const fromBrief = (brief?.needs_attention || []).slice(0, 3).map((item) => ({
    title: item.title,
    meta: item.sentence || "Kräver uppmärksamhet",
    level: "execute",
  }));
  const fromTodos = todos.slice(0, Math.max(0, 4 - fromBrief.length)).map((todo) => ({
    title: todo.text,
    meta: todo.needs_claude ? "Överlämnad till AI" : "Öppen uppgift",
    level: todo.needs_claude ? "monitor" : "execute",
  }));
  return [...fromBrief, ...fromTodos];
}

function calendarSummary(brief, feedEvents = []) {
  if (!brief && !feedEvents.length) return { acts: [], context: [], tomorrow: null, events: [], anchorDate: localDateIso() };

  // "Today" belongs to the device clock, not to the newest snapshot. A
  // delayed brief must never move the red today-line backwards in time.
  const anchorDate = localDateIso();
  const briefDate = brief?.forDate || brief?.createdAt?.slice(0, 10) || anchorDate;
  const briefAnchor = new Date(`${briefDate}T12:00:00`);
  const iso = (date) => date.toISOString().slice(0, 10);
  const shift = (days) => {
    const date = new Date(briefAnchor);
    date.setDate(date.getDate() + days);
    return iso(date);
  };

  const MONTHS = {
    januari: 0, februari: 1, mars: 2, april: 3, maj: 4, juni: 5,
    juli: 6, augusti: 7, september: 8, oktober: 9, november: 10, december: 11,
  };
  function parseSwedishRange(text) {
    const match = String(text || "").toLowerCase().match(
      /(\d{1,2})\s+(januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december)\s*[–-]\s*(\d{1,2})\s+(januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december)/
    );
    if (!match) return null;
    let startYear = briefAnchor.getFullYear();
    let endYear = startYear;
    const startMonth = MONTHS[match[2]];
    const endMonth = MONTHS[match[4]];
    if (endMonth < startMonth) endYear += 1;
    return {
      start: iso(new Date(startYear, startMonth, Number(match[1]), 12)),
      end: iso(new Date(endYear, endMonth, Number(match[3]), 12)),
    };
  }

  const acts = (brief?.acts || []).map((act) => ({
    time: act.time || "Idag",
    note: act.note || "",
  }));

  // Multi-day events such as vacations are deliberately stored in a
  // plain "Bakgrund" section by the brief producer. Calendar-specific
  // sections are accepted too so the adapter remains useful if the
  // producer later starts naming the section more explicitly.
  const context = (brief?.sections || [])
    .filter((section) => /bakgrund|kalender|schema/i.test(section.heading || ""))
    .flatMap((section) => (section.items || []).map((item) => ({
      title: item.title || section.heading || "Kalender",
      meta: item.sentence || "",
      source: section.source || null,
      start: item.start_date || item.start || null,
      end: item.end_date || item.end || null,
    })));

  const events = [
    ...context.map((item) => {
      const parsed = parseSwedishRange(item.meta);
      return {
        title: item.title,
        meta: item.meta,
        start: item.start || parsed?.start || briefDate,
        end: item.end || parsed?.end || item.start || parsed?.start || briefDate,
        kind: "span",
      };
    }),
    ...acts.filter((act) => act.note).map((act) => ({
      title: act.time,
      meta: act.note,
      start: briefDate,
      end: briefDate,
      kind: "today",
    })),
  ];
  if (brief?.tomorrow_line) {
    events.push({ title: "Imorgon", meta: brief.tomorrow_line, start: shift(1), end: shift(1), kind: "future" });
  }

  const normalizedTitle = (title) => String(title || "")
    .toLocaleLowerCase("sv-SE")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const overlaps = (left, right) => left.start <= right.end && right.start <= left.end;
  const feedTitles = feedEvents.map((event) => ({ title: normalizedTitle(event.title), event }));
  const briefOnlyEvents = events.filter((event) => {
    const title = normalizedTitle(event.title);
    return !feedTitles.some((candidate) => candidate.title === title && overlaps(candidate.event, event));
  });

  const seen = new Set();
  const mergedEvents = [...feedEvents, ...briefOnlyEvents].filter((event) => {
    const key = event.uid || `${String(event.title).toLowerCase()}|${event.start}|${event.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    acts,
    context,
    tomorrow: brief?.tomorrow_line || null,
    events: mergedEvents,
    anchorDate,
    briefDate,
    isStale: briefDate !== anchorDate,
  };
}

function missionStatus(brief, history = []) {
  const rows = brief?.service_status || [];
  const groups = new Map();
  history.forEach((row) => {
    const key = row.service_key || String(row.name || "").toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });

  const carried = new Map(rows.map((row) => [row.service_key || String(row.name || "").toLowerCase().split(" ")[0], row]));
  const definitions = [
    { key: "gmail", name: "Gmail", category: "Kommunikation", priority: 5 },
    { key: "loopia", name: "Loopia mail", category: "Kommunikation", priority: 5 },
    { key: "telia", name: "Telia", category: "Anslutning", priority: 4 },
    { key: "openinfra", name: "OpenInfra", category: "Anslutning", priority: 4 },
  ];
  const services = definitions.map((definition) => {
    const checks = groups.get(definition.key) || [];
    const latest = checks[0] || carried.get(definition.key) || {};
    const lastSuccess = checks.find((item) => item.verified && item.level === "ok")?.checked_at || null;
    return {
      ...definition,
      level: ["ok", "warn", "down", "unknown"].includes(latest.level) ? latest.level : "unknown",
      verified: latest.verified ?? (latest.level && latest.level !== "unknown"),
      text: latest.text || "Ingen verifierad kontroll ännu",
      method: latest.method || "Väntar på nästa statuskörning",
      responseMs: latest.response_ms ?? null,
      checkedAt: latest.checked_at || brief?.createdAt || null,
      lastSuccess,
      link: latest.link || latest.details?.link || null,
      history: checks.slice().reverse().map((item) => ({
        level: item.level,
        verified: item.verified,
        checkedAt: item.checked_at,
      })),
    };
  });

  const verifiedServices = services.filter((item) => item.verified);
  const weights = verifiedServices.reduce((sum, item) => sum + item.priority, 0);
  const points = { ok: 100, warn: 60, down: 0, unknown: 50 };
  const score = weights
    ? Math.round(verifiedServices.reduce((sum, item) => sum + points[item.level] * item.priority, 0) / weights)
    : null;
  return {
    score,
    verifiedCount: verifiedServices.length,
    services,
  };
}

function buildHeadline({ brief, briefDate, calendar, todos, mission }) {
  const today = localDateIso();

  // A saved headline is only trusted on the date it was created for.
  if (brief?.headline && briefDate === today) return brief.headline;

  const down = mission.services.filter((item) => item.level === "down").length;
  const warnings = mission.services.filter((item) => item.level === "warn").length;
  const unknown = mission.services.filter((item) => item.level === "unknown").length;
  const todayEvents = calendar.events.filter((event) => event.start <= today && event.end >= today);
  const isVacation = todayEvents.some((event) => /semester|ledig|vacation/i.test(`${event.title} ${event.meta || ""}`));

  if (down) {
    return `${down} ${down === 1 ? "kritisk tjänst har" : "kritiska tjänster har"} störningar. Prioritera felsökning före övrigt arbete.`;
  }

  if (isVacation) return "Semestern är igång — njut av ledigheten.";

  const tomorrow = new Date(`${today}T12:00:00+01:00`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowIso = localDateIso(tomorrow);
  const vacationTomorrow = calendar.events.some((event) =>
    /semester|ledig|vacation/i.test(`${event.title || ""} ${event.meta || ""}`)
    && event.start === tomorrowIso
  );
  if (vacationTomorrow) return "Semestern börjar imorgon — varva ner.";

  const parts = [];
  if (todayEvents.length) {
    parts.push(`${todayEvents.length} ${todayEvents.length === 1 ? "kalenderhändelse" : "kalenderhändelser"} idag.`);
  } else {
    parts.push("Lugnt kalenderläge idag.");
  }

  if (todos.length) {
    parts.push(`${todos.length} ${todos.length === 1 ? "uppgift väntar" : "uppgifter väntar"}.`);
  }

  if (warnings) {
    parts.push(`${warnings} ${warnings === 1 ? "tjänst behöver" : "tjänster behöver"} bevakas.`);
  } else if (unknown === mission.services.length) {
    parts.push("Tjänstestatus väntar på verifiering.");
  } else if (!unknown) {
    parts.push("Alla kritiska tjänster fungerar.");
  }

  return parts.slice(0, 2).join(" ");
}

function depotSummary(doc) {
  if (!doc) return { source: "unavailable", items: [] };
  const alertCount = Object.values(doc.alerts).filter(Boolean).length;
  return {
    source: "supabase",
    items: [
      { title: "Innehav", meta: `${doc.stocks.length} aktier · ${doc.funds.length} fonder`, level: "neutral" },
      { title: "Bevakning", meta: `${doc.watchlist.length} bolag · ${alertCount} prisvarningar`, level: alertCount ? "monitor" : "neutral" },
    ],
  };
}

function expeditionSummary(data) {
  if (!data) return { source: "unavailable", items: [] };
  const remaining = Math.max(0, data.total - data.packed);
  return {
    source: "supabase",
    items: [
      { title: "Sarek packlista", meta: data.total ? `${data.packed}/${data.total} klara · ${remaining} återstår` : "Listan är tom", level: remaining ? "monitor" : "ok" },
    ],
  };
}

export async function loadCommandCenter(ctx) {
  const [briefResult, todoResult, portfolioResult, expeditionResult, calendarResult, statusResult, weatherResult] = await Promise.allSettled([
    latestBrief(ctx), openTodos(ctx), portfolio(ctx), expedition(ctx), calendarFeeds(ctx), statusHistory(ctx), stockholmWeather(),
  ]);
  const brief = briefResult.status === "fulfilled" ? briefResult.value : null;
  const todos = todoResult.status === "fulfilled" ? todoResult.value : [];
  const portfolioDoc = portfolioResult.status === "fulfilled" ? portfolioResult.value : null;
  const expeditionData = expeditionResult.status === "fulfilled" ? expeditionResult.value : null;
  const calendarFeed = calendarResult.status === "fulfilled"
    ? calendarResult.value
    : { events: [], state: "unavailable" };
  const statusRows = statusResult.status === "fulfilled" ? statusResult.value : [];
  const weather = weatherResult.status === "fulfilled" ? weatherResult.value : null;
  const todayLabel = currentDateLabel();
  const briefDate = brief?.forDate || brief?.createdAt?.slice(0, 10) || null;
  const currentBrief = briefDate === localDateIso() ? brief : null;
  const focus = attentionItems(currentBrief, todos);
  const mission = missionStatus(currentBrief, statusRows);
  const calendarIsCurrent = calendarFeed.state === "ready" && isRecentCalendarSync(calendarFeed.syncedAt);
  const calendar = {
    ...calendarSummary(currentBrief, calendarFeed.events),
    sourceState: calendarFeed.state,
    syncedAt: calendarFeed.syncedAt || null,
    isCurrent: calendarIsCurrent,
  };
  const staleBriefLabel = briefDate && briefDate !== localDateIso()
    ? `Brief ${new Intl.DateTimeFormat("sv-SE", {
      day: "numeric", month: "long",
    }).format(new Date(`${briefDate}T12:00:00`))}`
    : "";
  const staleSuffix = staleBriefLabel
    ? ` · ${calendarIsCurrent ? "Livekalender · " : ""}${staleBriefLabel}`
    : "";
  const headline = buildHeadline({ brief: currentBrief, briefDate, calendar, todos, mission });

  return {
    brief: {
      eyebrow: `${todayLabel}${staleSuffix}`,
      headline,
      updatedAt: brief?.createdAt || null,
      execute: focus.filter((item) => item.level === "execute").length,
      monitor: mission.services.filter((item) => ["warn", "down"].includes(item.level)).length,
      opportunity: MOCK.marketplace.items.filter((item) => item.level === "opportunity").length,
    },
    weather,
    calendar,
    focus,
    missionStatus: mission,
    depot: depotSummary(portfolioDoc),
    marketplace: MOCK.marketplace,
    expedition: expeditionSummary(expeditionData),
    veteran: MOCK.veteran,
    aiInbox: {
      ...MOCK.aiInbox,
      items: [
        ...todos.filter((todo) => todo.claude_status === "requested").slice(0, 2).map((todo) => ({
          title: todo.text, meta: "AI arbetar med uppgiften", level: "monitor",
        })),
        ...MOCK.aiInbox.items,
      ],
    },
  };
}

export { MOCK };
