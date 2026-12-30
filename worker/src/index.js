// COMPASS trigger.
//
// GitHub's own scheduled events are best-effort and, for this repo, effectively
// useless on time: by October 2026 they ran only about half of the fires and
// started them 2-5 hours late. In 47 days of history no compass.yml schedule
// run started inside the morning window at all (earliest 10:59 CT), and the
// watchdog's 12:00 CT fire arrived between 14:00 and 18:30 CT. A
// workflow_dispatch call is an ordinary API request and starts within ~25 s.
//
// So this Worker is the only trigger that fires on time, for the editions AND
// for the watchdog that checks them:
//   - 08:15/08:45 and 13:15/13:45 CT it dispatches compass.yml (source=worker);
//   - 09:20 and 14:20 CT it dispatches watchdog.yml for the edition that was
//     just due, which verifies the shipped-marker and recovers a miss;
//   - at the same moment it checks the marker ITSELF and pushes an alert to the
//     owner's phone if it is missing. On 2026-12-30 GitHub had no runners to give:
//     the edition, its retry and the watchdog all sat queued, and nothing said so.
// GitHub's crons on both workflows remain as a last resort for a dead Worker.
// The workflow writes a dated shipped-marker, so whichever run ships first wins
// and the rest stand down.

const REPO = "hudson-theus/newsletter";
const WORKFLOW = "compass.yml";
const WATCHDOG = "watchdog.yml";

// event.cron is the expression exactly as written in wrangler.toml. These two
// dispatch the watchdog; every other cron dispatches the edition.
const WATCHDOG_CRONS = new Set(["20 14,15 * * *", "20 19,20 * * MON-FRI"]);

/** Hour, weekday and date on the Chicago wall clock, which is what the editions key off. */
function chicagoNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric", hour12: false, weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    hour: Number(get("hour")) % 24, weekday: get("weekday"),
    date: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

/**
 * Which edition, if any, is due right now.
 * Returning null is the normal case: half the cron fires exist only to cover the
 * other DST offset, and are expected to no-op.
 */
function editionDue({ hour, weekday }) {
  if (hour === 8) return "am";
  if (hour === 13 && !["Sat", "Sun"].includes(weekday)) return "pm";
  return null;
}

/**
 * Which edition the watchdog should verify right now: the one whose send time
 * (09:00 / 14:00 CT) passed twenty minutes ago. Null on the other DST twin.
 */
function watchdogDue({ hour, weekday }) {
  if (hour === 9) return "am";
  if (hour === 14 && !["Sat", "Sun"].includes(weekday)) return "pm";
  return null;
}

async function dispatch(workflow, inputs, token) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "compass-trigger",
        "Content-Type": "application/json",
      },
      // The dispatch API rejects raw booleans in `inputs`; these must be strings.
      body: JSON.stringify({ ref: "main", inputs }),
    },
  );
  // 204 No Content is success for this endpoint.
  if (res.status !== 204) {
    throw new Error(`dispatch failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return `dispatched ${workflow} ${JSON.stringify(inputs)}`;
}

/** GET from this repo's Actions API, retried once. */
async function actionsApi(path, token) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/actions/${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "compass-trigger",
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** Push to the owner's phone. ALERT_URL is an ntfy topic URL (a Worker secret). */
async function notify(env, title, body) {
  console.error(`ALERT ${title}: ${body}`);
  if (!env.ALERT_URL) {
    throw new Error("ALERT_URL secret is not set, so the alert above was only logged");
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(env.ALERT_URL, {
        method: "POST",
        // Header values must stay ASCII.
        headers: { Title: title, Click: `https://github.com/${REPO}/actions` },
        body,
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`alert push answered ${res.status}`);
      return `alerted: ${title}`;
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/**
 * Did the edition ship? Runs here, not on GitHub, so it still answers when
 * GitHub Actions is what broke. Alerts, with the reason, if it did not.
 */
async function verifyShipped(env, edition, date) {
  const ed = edition.toUpperCase();
  let runs;
  try {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN secret is not set");
    const found = await actionsApi(`artifacts?name=compass-${edition}-${date}`, env.GITHUB_TOKEN);
    if (found.artifacts.some((a) => !a.expired)) return `${edition} ${date} shipped`;
    const list = await actionsApi(
      "workflows/compass.yml/runs?event=workflow_dispatch&per_page=30", env.GITHUB_TOKEN);
    // This edition's slots fired 35 and 65 minutes ago.
    runs = list.workflow_runs.filter((r) => r.display_title === `COMPASS ${edition} · worker`
      && Date.now() - Date.parse(r.created_at) < 3 * 3600 * 1000);
  } catch (e) {
    return notify(env, `COMPASS ${ed}: could not check`,
      `Could not tell whether the ${date} edition shipped: ${e.message}. `
      + "A 401 means the Worker's GitHub token expired.");
  }
  // A Worker run that succeeded without leaving a marker stood down on purpose:
  // that is COMPASS_PAUSE. A run that tried to send and could not is a failure.
  if (runs.some((r) => r.conclusion === "success")) {
    return `${edition} ${date} not shipped, but its run stood down (paused) - no alert`;
  }
  let why;
  if (!runs.length) {
    why = "The Worker's dispatches created no run.";
  } else if (runs.some((r) => r.status === "in_progress")) {
    why = "A run is still working on it; it should send late by itself.";
  } else if (runs.some((r) => r.status !== "completed")) {
    why = "GitHub has not started the run (queued, no runner). It should send late by "
      + "itself if GitHub recovers before midnight CT. Check githubstatus.com.";
  } else {
    why = `Every run ended without sending (${runs.map((r) => r.conclusion).join(", ")}). `
      + "The watchdog will try a recovery run.";
  }
  return notify(env, `COMPASS ${ed} did not arrive`, `${date}: ${why}`);
}

async function run(env, cron) {
  const now = chicagoNow();
  const watchdog = WATCHDOG_CRONS.has(cron);
  const edition = watchdog ? watchdogDue(now) : editionDue(now);
  if (!edition) {
    return `no ${watchdog ? "watchdog" : "edition"} due (Chicago ${now.weekday} ${now.hour}:00)`;
  }
  if (!env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN secret is not set");
  }
  // source=worker lets the workflow honour the COMPASS_PAUSE switch for this
  // trigger, and lets the watchdog tell a Worker dispatch from a manual one.
  // date lets a run that GitHub starts on a later day stand down.
  const { date } = now;
  const [workflow, inputs] = watchdog
    ? [WATCHDOG, { edition, date }]
    : [WORKFLOW, { edition, send: "true", force: "false", source: "worker", date }];
  // One retry. A single failed fetch must not cost an edition.
  try {
    return await dispatch(workflow, inputs, env.GITHUB_TOKEN);
  } catch (e) {
    console.log(`first attempt failed (${e.message}) — retrying`);
    await new Promise((r) => setTimeout(r, 5000));
    return await dispatch(workflow, inputs, env.GITHUB_TOKEN);
  }
}

/** The alert check for a watchdog slot; independent of whether the dispatch works. */
async function check(env, cron) {
  const now = chicagoNow();
  const edition = WATCHDOG_CRONS.has(cron) ? watchdogDue(now) : null;
  return edition ? verifyShipped(env, edition, now.date) : "no edition to verify";
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      check(env, event.cron).then(
        (m) => console.log(m),
        (e) => console.error(`COMPASS alert check FAILED: ${e.message}`),
      ),
    );
    ctx.waitUntil(
      run(env, event.cron).then(
        (m) => console.log(m),
        (e) => console.error(`COMPASS trigger FAILED: ${e.message}`),
      ),
    );
  },

  // GET /fred?series=ID proxies FRED's official API for market.py. The key stays a
  // Worker secret (it is never in the public repo or a workflow log), and only the
  // series COMPASS charts are served, so this cannot be used as an open FRED proxy.
  // GET /spy?src=nasdaq|tiingo&kind=... serves SPY for the cover (see spy() below).
  // GET / reports what the Worker would do right now, so the whole chain can be
  // verified without waiting for a cron fire. It never dispatches.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/fred") return fred(url, env, ctx);
    if (url.pathname === "/spy") return spy(url, env);
    // Anything else that is not the status page is refused, so market.py can tell
    // "this Worker has no such route" from a real answer.
    if (url.pathname !== "/") {
      return Response.json({ error: "no such route" }, { status: 404 });
    }
    const now = chicagoNow();
    return Response.json({
      chicago: `${now.weekday} ${String(now.hour).padStart(2, "0")}:00`,
      edition_due: editionDue(now),
      token_configured: Boolean(env.GITHUB_TOKEN),
      alert_configured: Boolean(env.ALERT_URL),
      fred_configured: Boolean(env.FRED_API_KEY),
      tiingo_configured: Boolean(env.TIINGO_TOKEN),
      repo: REPO,
    });
  },
};

// SPY for the cover chart, the rail and the ticker.
//
// From 2026-11-10 api.nasdaq.com answered 403 to every request from GitHub's
// runners while still answering a laptop, and the cover fell back to the 10Y
// chart for a week with nothing but a ::warning:: to show for it. Two routes:
//   src=nasdaq  the same public quote API, fetched from Cloudflare's network
//               instead of GitHub's. No key.
//   src=tiingo  Tiingo's API, keyed (TIINGO_TOKEN secret), as the source that
//               does not depend on an unkeyed endpoint tolerating cloud IPs.
// Only SPY, and only the handful of calls market.py makes, so this is not an open
// proxy for either API. Nothing is cached: the intraday tape must be live.
const NASDAQ_KINDS = new Set(["info", "chart", "historical"]);
const TIINGO_KINDS = new Set(["daily", "iex", "quote"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

async function spy(url, env) {
  const src = url.searchParams.get("src");
  const kind = url.searchParams.get("kind") || "";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  if ((from && !DAY.test(from)) || (to && !DAY.test(to))) {
    return Response.json({ error: "from/to must be YYYY-MM-DD" }, { status: 400 });
  }
  let api, headers;
  if (src === "nasdaq" && NASDAQ_KINDS.has(kind)) {
    api = `https://api.nasdaq.com/api/quote/SPY/${kind}?assetclass=etf`;
    if (kind === "historical") {
      if (!from || !to) return Response.json({ error: "historical needs from and to" }, { status: 400 });
      api += `&fromdate=${from}&todate=${to}&limit=400`;
    }
    headers = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Origin: "https://www.nasdaq.com",
      Referer: "https://www.nasdaq.com/",
    };
  } else if (src === "tiingo" && TIINGO_KINDS.has(kind)) {
    if (!env.TIINGO_TOKEN) {
      return Response.json({ error: "TIINGO_TOKEN secret is not set" }, { status: 503 });
    }
    if (kind === "daily") {
      if (!from) return Response.json({ error: "daily needs from" }, { status: 400 });
      api = `https://api.tiingo.com/tiingo/daily/SPY/prices?startDate=${from}`;
    } else if (kind === "iex") {
      if (!from) return Response.json({ error: "iex needs from" }, { status: 400 });
      // afterHours brings in the pre-market, which the morning cover draws dimmed.
      api = `https://api.tiingo.com/iex/SPY/prices?startDate=${from}`
        + "&resampleFreq=5min&afterHours=true";
    } else {
      api = "https://api.tiingo.com/iex/SPY";
    }
    headers = {
      "User-Agent": "compass-trigger",
      Accept: "application/json",
      Authorization: `Token ${env.TIINGO_TOKEN}`,
    };
  } else {
    return Response.json({ error: "not served" }, { status: 404 });
  }
  let res;
  try {
    res = await fetch(api, { headers });
  } catch (e) {
    return Response.json({ error: `${src} unreachable: ${e.message}` }, { status: 502 });
  }
  if (!res.ok) {
    return Response.json({ error: `${src} answered ${res.status}` }, { status: 502 });
  }
  // Passed through as-is: market.py parses each source's own shape.
  return new Response(await res.text(), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// The series market.py reads. Anything else is refused.
const FRED_SERIES = new Set([
  "DRCRELEXFACBS", "CPIAUCSL", "CPILFESL", "UNRATE", "BAMLH0A0HYM2",
]);

async function fred(url, env, ctx) {
  const id = url.searchParams.get("series") || "";
  if (!FRED_SERIES.has(id)) {
    return Response.json({ error: "series not served" }, { status: 404 });
  }
  if (!env.FRED_API_KEY) {
    return Response.json({ error: "FRED_API_KEY secret is not set" }, { status: 503 });
  }
  // FRED publishes these monthly or quarterly (daily for the HY spread); an hour
  // of edge cache costs nothing in freshness and keeps the key's quota untouched.
  const cache = caches.default;
  const key = new Request(`https://fred-cache.compass/${id}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const api = "https://api.stlouisfed.org/fred/series/observations"
    + `?series_id=${id}&api_key=${env.FRED_API_KEY}&file_type=json`
    + "&sort_order=desc&limit=24";
  const res = await fetch(api, { headers: { "User-Agent": "compass-trigger" } });
  if (!res.ok) {
    return Response.json({ error: `FRED answered ${res.status}` }, { status: 502 });
  }
  const body = await res.json();
  const obs = (body.observations || [])
    .filter((o) => o.value !== ".")
    .map((o) => ({ date: o.date, value: Number(o.value) }));
  const out = Response.json({ series: id, observations: obs },
    { headers: { "Cache-Control": "public, max-age=3600" } });
  ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}
