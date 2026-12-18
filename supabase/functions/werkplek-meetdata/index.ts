// Supabase Edge Function: werkplek-meetdata
//
// Leest data/metingen.csv (Kor-sonde / YSI EXO, LWS-metingen) uit de PRIVATE repo
// Remyster/DatabricksData en geeft hem terug aan de iPad Werkplek. Het GitHub-token
// staat alleen hier als secret, nooit in de browser of in de (publieke) app-repo.
//
// GET leest dit ene bestand. POST (v2) zet een nieuwe Kor-export in exports/ en verder niets:
// alleen .csv, alleen een echte Kor-export (kolommen gecontroleerd), nooit overschrijven.
// Een GitHub Action in de repo draait daarna verwerk.py en werkt metingen.csv bij.
// Repo, branch en paden staan vast in de code, zodat het token nergens anders bij kan.
//
// Zelfde stijl als werkplek-ai: gewoon JS zonder imports/types, zodat het bestand ook
// los in een test-pagina kan draaien.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GITHUB_METINGEN_TOKEN  fine-grained token, alleen Remyster/DatabricksData, Contents: read and write
//   APP_ORIGIN             (bestaat al, gedeeld met werkplek-ai)
//   ALLOWED_USER_IDS       (bestaat al, gedeeld met werkplek-ai)
// Automatisch aanwezig: SUPABASE_URL, SUPABASE_ANON_KEY.

var REPO = "Remyster/DatabricksData";
var BRANCH = "main";
var PATH = "data/metingen.csv";
var MAX_BYTES = 20 * 1024 * 1024;
var EXPORT_DIR = "exports/";
var MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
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
    "access-control-allow-methods": "GET, POST, OPTIONS",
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

// ---- Upload (v2) ----
function safeExportName(name) {
  var base = String(name || "").split(/[\\/]/).pop().trim().replace(/\s+/g, "-");
  if (!/^[A-Za-z0-9._()-]{1,100}\.csv$/i.test(base) || base.indexOf("..") !== -1) throw new Error("Bestandsnaam moet op .csv eindigen, zonder rare tekens");
  return base;
}

function base64ToBytes(data) {
  if (typeof data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Ongeldig bestand");
  var bin = atob(data);
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Een Kor-export is UTF-16 (soms UTF-8) en heeft vaste kolomkoppen. Zo kan er niks anders de repo in.
function looksLikeKor(bytes) {
  var text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
  else text = new TextDecoder("utf-8").decode(bytes);
  return text.indexOf("TIME (HH:MM:SS)") !== -1 && text.indexOf("SITE NAME") !== -1 && text.indexOf("FILE NAME") !== -1;
}

async function uploadExport(token, name, bytes, request) {
  var headers = { Authorization: "Bearer " + token, "User-Agent": "werkplek-meetdata", "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github+json" };
  var url = "https://api.github.com/repos/" + REPO + "/contents/" + EXPORT_DIR + encodeURIComponent(name);
  var exists = await withTimeout(function (signal) { return request(url + "?ref=" + BRANCH, { signal: signal, headers: headers }); }, UPSTREAM_TIMEOUT_MS);
  if (exists.status === 200) throw Object.assign(new Error("Deze export staat er al"), { code: "EXISTS" });
  if (exists.status === 401 || exists.status === 403) throw Object.assign(new Error("GitHub token rejected"), { code: "TOKEN" });
  var bin = "";
  for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  var put = await withTimeout(function (signal) {
    return request(url, { method: "PUT", signal: signal, headers: Object.assign({ "Content-Type": "application/json" }, headers),
      body: JSON.stringify({ message: "Kor-export toegevoegd via iPad Werkplek: " + name, content: btoa(bin), branch: BRANCH }) });
  }, UPSTREAM_TIMEOUT_MS);
  if (put.status === 401 || put.status === 403) throw Object.assign(new Error("Token mag niet schrijven (Contents: read and write nodig)"), { code: "READONLY" });
  if (put.status === 422) throw Object.assign(new Error("Deze export staat er al"), { code: "EXISTS" });
  if (!put.ok) throw Object.assign(new Error("GitHub HTTP " + put.status), { code: "UPSTREAM" });
}

function createHandler(env, deps) {
  var request = (deps && deps.fetch) || fetch;
  return async function handleRequest(req) {
    var appOrigin;
    try { appOrigin = requireEnv(env, "APP_ORIGIN"); }
    catch (error) { return jsonResponse(500, { error: error.message }, null); }

    if (req.method === "OPTIONS") return preflightResponse(appOrigin);
    if (req.headers.get("origin") !== appOrigin) return jsonResponse(403, { error: "Origin not allowed" }, null);
    if (req.method !== "GET" && req.method !== "POST") return jsonResponse(405, { error: "Method not allowed" }, appOrigin);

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

    if (req.method === "POST") {
      var name, bytes;
      try {
        var text = await req.text();
        if (text.length > MAX_UPLOAD_BYTES * 1.4) return jsonResponse(413, { error: "Bestand te groot (max 5 MB)" }, appOrigin);
        var body = JSON.parse(text);
        name = safeExportName(body && body.name);
        bytes = base64ToBytes(body && body.data);
        if (bytes.length > MAX_UPLOAD_BYTES) return jsonResponse(413, { error: "Bestand te groot (max 5 MB)" }, appOrigin);
        if (!looksLikeKor(bytes)) return jsonResponse(400, { error: "Dit is geen Kor-export (kolommen niet gevonden)", code: "NOTKOR" }, appOrigin);
      } catch (error) { return jsonResponse(400, { error: error.message }, appOrigin); }
      try {
        await uploadExport(githubToken, name, bytes, request);
        return jsonResponse(200, { ok: true, name: name }, appOrigin);
      } catch (error) {
        var upCode = error && error.code || "UPSTREAM";
        console.error("werkplek-meetdata upload:", upCode);
        return jsonResponse(upCode === "EXISTS" ? 409 : 502, { error: error.message, code: upCode }, appOrigin);
      }
    }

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
