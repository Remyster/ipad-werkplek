// Supabase Edge Function: werkplek-meetdata
//
// Leest data/metingen.csv (Kor-sonde / YSI EXO, LWS-metingen) uit de PRIVATE repo
// Remyster/DatabricksData en geeft hem terug aan de iPad Werkplek. Het GitHub-token
// staat alleen hier als secret, nooit in de browser of in de (publieke) app-repo.
//
// Alleen lezen, en alleen dit ene bestand: repo, branch en pad staan vast in de code,
// zodat het token via deze functie nergens anders bij kan.
//
// Zelfde stijl als werkplek-ai: gewoon JS zonder imports/types, zodat het bestand ook
// los in een test-pagina kan draaien.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GITHUB_METINGEN_TOKEN  fine-grained token, alleen Remyster/DatabricksData, Contents: read-only
//   APP_ORIGIN             (bestaat al, gedeeld met werkplek-ai)
//   ALLOWED_USER_IDS       (bestaat al, gedeeld met werkplek-ai)
// Automatisch aanwezig: SUPABASE_URL, SUPABASE_ANON_KEY.

var REPO = "Remyster/DatabricksData";
var BRANCH = "main";
var PATH = "data/metingen.csv";
var MAX_BYTES = 20 * 1024 * 1024;
var UPSTREAM_TIMEOUT_MS = 20000;

function requireEnv(env, name) {
  var value = env.get(name);
  if (!value) throw new Error("Server misconfigured: missing " + name);
  return value;
}

function parseAllowedUserIds(raw) {
  var ids = raw.split(",").map(function (item) { return item.trim(); }).filter(Boolean);
  if (ids.length === 0) throw new Error("Server misconfigured: ALLOWED_USER_IDS is empty");
  return ids;
}

function bearerToken(request) {
  var header = request.headers.get("authorization") || "";
  if (header.slice(0, 7).toLowerCase() !== "bearer ") throw new Error("Missing bearer token");
  var token = header.slice(7).trim();
  if (!token) throw new Error("Missing bearer token");
  return token;
}

async function withTimeout(run, ms) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, ms);
  try { return await run(controller.signal); } finally { clearTimeout(timer); }
}

async function fetchSupabaseUserId(supabaseUrl, anonKey, jwt, request) {
  var data = await withTimeout(async function (signal) {
    var response = await request(supabaseUrl.replace(/\/$/, "") + "/auth/v1/user", {
      method: "GET", signal: signal, headers: { apikey: anonKey, Authorization: "Bearer " + jwt }
    });
    if (!response.ok) throw new Error("Invalid or expired session");
    return response.json();
  }, UPSTREAM_TIMEOUT_MS);
  if (!data || typeof data.id !== "string" || !data.id) throw new Error("Invalid or expired session");
  return data.id;
}

function jsonResponse(status, body, corsOrigin) {
  var headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (corsOrigin) { headers["access-control-allow-origin"] = corsOrigin; headers["vary"] = "Origin"; }
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}

function preflightResponse(corsOrigin) {
  return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": corsOrigin,
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "vary": "Origin"
  } });
}

// Inhoud en laatste commit van het bestand. De inhoud wordt nooit gelogd.
async function fetchCsv(token, request) {
  var headers = { Authorization: "Bearer " + token, "User-Agent": "werkplek-meetdata", "X-GitHub-Api-Version": "2022-11-28" };
  var base = "https://api.github.com/repos/" + REPO;
  var file = await withTimeout(function (signal) {
    return request(base + "/contents/" + PATH + "?ref=" + BRANCH, { signal: signal, headers: Object.assign({ Accept: "application/vnd.github.raw" }, headers) });
  }, UPSTREAM_TIMEOUT_MS);
  if (file.status === 403 && file.headers.get("x-ratelimit-remaining") === "0") throw Object.assign(new Error("GitHub rate limit"), { code: "UPSTREAM" });
  if (file.status === 401 || file.status === 403) throw Object.assign(new Error("GitHub token rejected"), { code: "TOKEN" });
  if (file.status === 404) throw Object.assign(new Error("File or repo not found for this token"), { code: "NOTFOUND" });
  if (!file.ok) throw Object.assign(new Error("GitHub HTTP " + file.status), { code: "UPSTREAM" });
  var csv = await file.text();
  if (csv.length > MAX_BYTES) throw Object.assign(new Error("File too large"), { code: "UPSTREAM" });
  // Wanneer is hij voor het laatst bijgewerkt? Niet belangrijk genoeg om op te falen.
  var updated = null;
  try {
    var log = await withTimeout(function (signal) {
      return request(base + "/commits?per_page=1&sha=" + BRANCH + "&path=" + encodeURIComponent(PATH), { signal: signal, headers: Object.assign({ Accept: "application/vnd.github+json" }, headers) });
    }, UPSTREAM_TIMEOUT_MS);
    if (log.ok) {
      var commits = await log.json();
      if (Array.isArray(commits) && commits[0] && commits[0].commit) updated = commits[0].commit.committer && commits[0].commit.committer.date || null;
    }
  } catch (error) { /* zonder datum gaat het ook */ }
  return { csv: csv, updated: updated };
}

function createHandler(env, deps) {
  var request = (deps && deps.fetch) || fetch;
  return async function handleRequest(req) {
    var appOrigin;
    try { appOrigin = requireEnv(env, "APP_ORIGIN"); }
    catch (error) { return jsonResponse(500, { error: error.message }, null); }

    if (req.method === "OPTIONS") return preflightResponse(appOrigin);
    if (req.headers.get("origin") !== appOrigin) return jsonResponse(403, { error: "Origin not allowed" }, null);
    if (req.method !== "GET") return jsonResponse(405, { error: "Method not allowed" }, appOrigin);

    var jwt;
    try { jwt = bearerToken(req); }
    catch (error) { return jsonResponse(401, { error: error.message }, appOrigin); }

    var supabaseUrl, anonKey, allowed, githubToken;
    try {
      supabaseUrl = requireEnv(env, "SUPABASE_URL");
      anonKey = requireEnv(env, "SUPABASE_ANON_KEY");
      allowed = parseAllowedUserIds(requireEnv(env, "ALLOWED_USER_IDS"));
    } catch (error) { return jsonResponse(500, { error: error.message }, appOrigin); }

    var userId;
    try { userId = await fetchSupabaseUserId(supabaseUrl, anonKey, jwt, request); }
    catch (error) { return jsonResponse(401, { error: "Invalid or expired session" }, appOrigin); }
    if (allowed.indexOf(userId) === -1) return jsonResponse(403, { error: "Account not authorized" }, appOrigin);

    githubToken = env.get("GITHUB_METINGEN_TOKEN");
    if (!githubToken) return jsonResponse(503, { error: "GITHUB_METINGEN_TOKEN is not set" }, appOrigin);

    try {
      var result = await fetchCsv(githubToken, request);
      return jsonResponse(200, { csv: result.csv, updated: result.updated, fetched: new Date().toISOString() }, appOrigin);
    } catch (error) {
      var code = error && error.code || "UPSTREAM";
      console.error("werkplek-meetdata:", code);
      return jsonResponse(code === "TOKEN" ? 502 : code === "NOTFOUND" ? 404 : 502, { error: error.message, code: code }, appOrigin);
    }
  };
}

if (typeof Deno !== "undefined" && typeof Deno.serve === "function") {
  Deno.serve(createHandler({ get: function (name) { return Deno.env.get(name); } }));
}
