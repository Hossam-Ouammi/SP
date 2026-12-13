/* Real HTTP/authentication + PDF integration. This script owns a temporary
 * SQLite database and mocks SMTP in the child process before app.js loads.
 * No production/development database or real mail service is ever used. */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const bcrypt = require("bcryptjs");

const root = path.resolve(__dirname, "..");
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "sp-remuneration-export-"));
const databasePath = path.join(temporaryDirectory, "test.db");
const preloaderPath = path.join(temporaryDirectory, "smtp-preload.cjs");
const password = "Releve!Handler2026";
Object.assign(process.env, {
  NODE_ENV: "test", DATABASE_PATH: databasePath, SEED_DEMO_DATA: "",
  SESSION_SECRET: crypto.randomBytes(48).toString("hex"),
  AUDIT_SECRET: crypto.randomBytes(48).toString("hex"),
  INITIAL_SUPERADMIN_NAME: "", INITIAL_SUPERADMIN_EMAIL: "", INITIAL_SUPERADMIN_PASSWORD: "",
  PUSH_ENABLE_IN_MEMORY_REMINDERS: "false", BACKUP_SEANCES_ENABLED: "false",
});
const { initialiserBaseDeDonnees, fermerBaseDeDonnees, run, all } = require("../models/db");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

class SessionClient {
  constructor(baseUrl) { this.baseUrl = baseUrl; this.cookies = new Map(); this.csrf = ""; }
  async request(method, pathname, body, overrides = {}) {
    const headers = {
      "x-requested-with": "XMLHttpRequest", origin: this.baseUrl,
      cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "),
      ...(!["GET", "HEAD"].includes(method) && this.csrf ? { "x-csrf-token": this.csrf } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}), ...overrides,
    };
    for (const key of Object.keys(headers)) if (headers[key] === null) delete headers[key];
    const response = await fetch(this.baseUrl + pathname, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual", signal: AbortSignal.timeout(60000),
    });
    for (const entry of response.headers.getSetCookie()) {
      const first = entry.split(";", 1)[0], separator = first.indexOf("=");
      if (separator > 0) this.cookies.set(first.slice(0, separator), first.slice(separator + 1));
    }
    if (response.headers.get("x-csrf-token")) this.csrf = response.headers.get("x-csrf-token");
    const buffer = Buffer.from(await response.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buffer.toString("utf8")); } catch (error) { /* PDF/HTML response. */ }
    return { status: response.status, headers: response.headers, buffer, json, text: buffer.toString("utf8") };
  }
  async login(email) {
    const response = await this.request("POST", "/api/auth/login", { username: email, mot_de_passe: password });
    status(response, 200, "Authenticated session");
    assert.ok(this.csrf, "Authentication returns a CSRF token");
  }
}

function status(response, expected, label) {
  assert.equal(response.status, expected, `${label}: expected ${expected}, got ${response.status}: ${response.text.slice(0, 500)}`);
}

async function user(publicId, roles) {
  const email = `${publicId.toLowerCase()}@example.test`;
  const result = await run(`INSERT INTO utilisateurs
    (nom,email,mot_de_passe,public_id,est_admin,acces_active,statut_compte,
     doit_changer_mot_de_passe,session_version,tarif_horaire,peut_voir_monetisation)
    VALUES (?,?,?,?,?,1,'active',0,1,300,1)`,
  [`Private account name ${publicId}`, email, await bcrypt.hash(password, 4), publicId, roles.includes("super_admin") ? 1 : 0]);
  for (const role of roles) await run("INSERT INTO utilisateur_roles(utilisateur_id,role,accorde_par) VALUES (?,?,?)", [result.id, role, result.id]);
  return { id: result.id, publicId, email };
}

async function attach(handler, professor) {
  await run("INSERT INTO rattachements_professeurs(handler_id,professeur_id,actif,cree_par) VALUES (?,?,1,?)", [handler.id, professor.id, handler.id]);
}

async function lesson(handler, professor, student, options = {}) {
  const { date = "2020-01-10", start = "09:00", end = "10:00", minutes = 60,
    parent = "Zahra ParentSurname",
    statut = "planifiee", essai = 0, tarif = 90, personnalise = null, deleted = null } = options;
  await run(`INSERT INTO seances
    (titre,etudiant,parent,matiere,compte,est_essai,date,heure_debut,heure_fin,duree_minutes,
     statut_seance,prix,statut_paiement,cree_par,modifie_par,utilisateur_id,handler_id,intervenant_id,
     tarif_horaire_applique,tarif_horaire_personnalise,deleted_at)
    VALUES (?,?,?,'Maths','Cours',?,?,?,?,?,?,0,'non_payee',?,?,?,?,?,?,?,?)`,
  [`Séance ${student}`, student, parent, essai, date, start, end, minutes, statut,
    handler.id, handler.id, handler.id, handler.id, professor.id, tarif, personnalise, deleted]);
}

async function prepareDatabase() {
  await initialiserBaseDeDonnees();
  const a = await user("HD-801", ["handler", "professeur", "super_admin"]);
  const b = await user("HD-802", ["handler"]);
  const shared = await user("PR-801", ["professeur"]);
  const other = await user("PR-802", ["professeur"]);
  const admin = await user("AD-801", ["super_admin"]);
  await attach(a, shared);
  await attach(b, shared);
  await attach(a, other);
  await attach(b, a);
  await lesson(a, shared, "Noah SecretSurname", { minutes: 90, end: "10:30", tarif: 90 });
  await lesson(a, shared, "Lina PrivateSurname", { date: "2020-01-11", essai: 1, tarif: 999 });
  await lesson(a, shared, "Adam CustomSurname", { date: "2020-01-12", tarif: 155, personnalise: 155 });
  await lesson(a, shared, "OutsidePeriod", { date: "2019-12-31", tarif: 600 });
  await lesson(a, shared, "CancelledStudent", { date: "2020-01-13", statut: "annulee", tarif: 700 });
  await lesson(a, shared, "FutureStudent", { date: "2099-01-01", tarif: 800 });
  await lesson(a, shared, "FutureFalseDone", { date: "2099-01-02", statut: "faite", tarif: 800 });
  await lesson(a, shared, "DeletedStudent", { date: "2020-01-14", deleted: "2020-01-15 12:00:00", tarif: 900 });
  await lesson(a, other, "OtherTeacher", { date: "2020-01-15", tarif: 1000 });
  await lesson(b, shared, "OtherTeam", { date: "2020-01-16", tarif: 180 });
  await lesson(b, a, "DualRole", { date: "2020-01-17", tarif: 220 });
  return { a, b, shared, other, admin };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function preloaderSource() {
  return `
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const nodemailer = require(${JSON.stringify(require.resolve("nodemailer"))});
let failed = false;
let mailId = 0;
process.on('message', message => {
  if (message.type === 'smtp-mode') {
    failed = Boolean(message.failed);
    process.send({ type: 'smtp-mode-set', failed });
  }
});
nodemailer.createTransport = options => ({
  transporter: { options: { ...options } },
  async sendMail(message) {
    const id = ++mailId;
    process.send({ type: 'mail', id, failed, to: message.to, subject: message.subject,
      text: message.text, html: message.html,
      attachments: message.attachments.map(item => ({ filename: item.filename,
        contentType: item.contentType, base64: Buffer.from(item.content).toString('base64') })) });
    if (failed) throw new Error('SMTP test refusal');
    return { accepted: [message.to], rejected: [], pending: [] };
  },
  close() {},
});
for (const api of [fs, fsPromises]) {
  for (const method of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync']) {
    if (typeof api[method] !== 'function') continue;
    const original = api[method].bind(api);
    api[method] = (...args) => {
      const filename = String(args[0] || '');
      if (/\\.(?:pdf|eml)$/i.test(filename) || /dev-emails|outbox/i.test(filename)) {
        process.send({ type: 'forbidden-write', filename });
        throw new Error('A remuneration export must not be archived');
      }
      return original(...args);
    };
  }
}
`;
}

async function snapshotBusiness() {
  const tables = await all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('sessions','journal_auth','sqlite_sequence','references_releves_remuneration') ORDER BY name");
  const snapshot = {};
  for (const { name } of tables) snapshot[name] = await all(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
  return snapshot;
}

async function numeroReference(handlerId) {
  const rows = await all("SELECT dernier_numero FROM references_releves_remuneration WHERE handler_id = ?", [handlerId]);
  return Number(rows[0]?.dernier_numero || 0);
}

async function main() {
  let server;
  let stderr = "";
  const events = [];
  try {
    const fixtures = await prepareDatabase();
    fs.writeFileSync(preloaderPath, preloaderSource());
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--require", preloaderPath, "app.js"], {
      cwd: root, env: { ...process.env, HOST: "127.0.0.1", PORT: String(port),
        SMTP_HOST: "smtp.example.test", SMTP_USER: "sender@example.test", SMTP_PASS: "test-only-secret",
        ACCOUNT_EMAIL_DRY_RUN: "false", CENTRAL_CALENDAR_TIMEZONE: "Africa/Casablanca",
        PUPPETEER_EXECUTABLE_PATH: "", PUPPETEER_DISABLE_SANDBOX: "true" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    server.stdout.on("data", () => {});
    server.stderr.on("data", chunk => { stderr += chunk; });
    server.on("message", message => events.push(message));
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) throw new Error(`Server exited during boot: ${stderr}`);
      try { if ((await fetch(baseUrl + "/health")).ok) { ready = true; break; } } catch (error) { /* Starting. */ }
      await delay(100);
    }
    assert.ok(ready, `Server must start: ${stderr}`);
    const clients = {};
    for (const [label, identity] of Object.entries(fixtures)) {
      if (label === "other") continue;
      clients[label] = new SessionClient(baseUrl);
      await clients[label].login(identity.email);
    }
    const before = await snapshotBusiness();
    const body = { intervenant_id: fixtures.shared.id, du: "2020-01-01", au: "2020-01-31", format: "pdf" };
    let response = await new SessionClient(baseUrl).request("POST", "/api/monetisation/releve", body);
    status(response, 401, "Anonymous export forbidden");
    for (const label of ["shared", "admin"]) {
      response = await clients[label].request("POST", "/api/monetisation/releve", body);
      status(response, 403, `${label} cannot issue a Handler statement`);
    }
    response = await clients.a.request("POST", "/api/monetisation/releve", body, { "x-csrf-token": null });
    status(response, 403, "Missing CSRF token");
    response = await clients.a.request("POST", "/api/monetisation/releve", body, { origin: "https://attacker.example.test" });
    status(response, 403, "Cross-origin export forbidden");
    response = await clients.a.request("POST", "/api/monetisation/releve", body, { origin: null, "x-requested-with": null });
    status(response, 403, "Missing request provenance");
    assert.equal(response.json.code, "REQUEST_PROVENANCE_REQUIRED");
    for (const patch of [
      { intervenant_id: undefined }, { intervenant_ids: [fixtures.shared.id, fixtures.other.id] },
      { du: "2020-02-30" }, { du: "2020-01-32" }, { du: "2020-01-31", au: "2020-01-01" },
      { du: "2020-01-01", au: "2099-01-31" }, { du: "" }, { au: "" },
      { mode: "global" }, { format: "html" }, { envoyer_email: "true" },
    ]) {
      response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, ...patch });
      status(response, 400, `Invalid export input ${JSON.stringify(patch)}`);
    }
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, handler_id: fixtures.b.id });
    status(response, 404, "Cannot choose another issuing team");
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, intervenant_id: fixtures.a.id });
    status(response, 404, "Handler's own lessons in another team cannot be exported by that Handler");
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, du: "2021-01-01", au: "2021-01-31" });
    status(response, 422, "No realised lessons in selected period");
    assert.equal(events.filter(event => event.type === "mail").length, 0, "Rejected requests must not send any mail");

    response = await clients.a.request("GET", "/api/monetisation?mode=custom&du=2020-01-01&au=2020-01-31");
    status(response, 200, "Handler monetisation");
    const cards = response.json.monetisation.intervenants;
    assert.equal(cards.find(card => card.intervenant_id === fixtures.shared.id).peut_exporter_releve, true);
    assert.equal(cards.find(card => card.intervenant_id === fixtures.a.id).peut_exporter_releve, false,
      "Other-team-only income does not receive an export action");
    response = await clients.shared.request("GET", "/api/monetisation?mode=custom&du=2020-01-01&au=2020-01-31");
    status(response, 200, "Professor monetisation");
    assert.ok(response.json.monetisation.intervenants.every(card => card.peut_exporter_releve === false));
    response = await clients.a.request("GET", "/api/admin-analytics/monetisation?mode=custom&du=2020-01-01&au=2020-01-31");
    status(response, 200, "Separate SuperAdmin analytics");
    assert.ok(response.json.monetisation.intervenants.every(card => card.peut_exporter_releve === false));

    response = await clients.a.request("POST", "/api/monetisation/releve", {
      ...body, email: fixtures.b.email, handler_public_id: fixtures.b.publicId,
    });
    status(response, 200, "One professor's full period PDF");
    assert.match(response.headers.get("content-type"), /application\/pdf/);
    assert.equal(response.headers.get("x-releve-email"), "sent");
    assert.equal(response.headers.get("x-releve-reference"), "REL-HD-801-00001");
    assert.equal(await numeroReference(fixtures.a.id), 1, "A successful email consumes one reference for this Handler");
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.equal(response.buffer.subarray(0, 5).toString(), "%PDF-");
    assert.ok(response.buffer.length > 1000, "A real PDF was generated by Chromium");
    let mail = events.filter(event => event.type === "mail").at(-1);
    assert.equal(mail.to, fixtures.a.email, "Email recipient is the authenticated Handler's server-side address");
    assert.equal(mail.attachments.length, 1);
    assert.deepEqual(Buffer.from(mail.attachments[0].base64, "base64"), response.buffer, "Email and browser receive exactly the same PDF bytes");
    assert.ok(response.headers.get("content-disposition").includes(mail.attachments[0].filename));
    for (const text of ["REL-HD-801-00001", fixtures.a.publicId, fixtures.shared.publicId, "01/01/2020", "31/01/2020", "290,00 DH"]) {
      assert.ok(mail.text.includes(text), `Email briefing includes ${text}`);
    }
    assert.ok(response.headers.get("content-disposition").toLowerCase().includes(fixtures.shared.publicId.toLowerCase()),
      "The PDF filename identifies the professor without exposing private student names");

    const emailCountAvantOptionnel = events.filter(event => event.type === "mail").length;
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, envoyer_email: false });
    status(response, 200, "PDF download without email copy");
    assert.equal(response.headers.get("x-releve-email"), "skipped");
    assert.match(response.headers.get("content-type"), /application\/pdf/);
    assert.equal(response.buffer.subarray(0, 5).toString(), "%PDF-");
    assert.equal(events.filter(event => event.type === "mail").length, emailCountAvantOptionnel,
      "The unchecked email option returns the PDF without sending mail");
    const referenceSansEmail = response.headers.get("x-releve-reference");
    assert.equal(referenceSansEmail, "REL-HD-801-00002");
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, envoyer_email: false });
    status(response, 200, "Repeated download-only calculation");
    assert.equal(response.headers.get("x-releve-reference"), referenceSansEmail,
      "Download-only calculations reuse the same next reference");
    assert.equal(await numeroReference(fixtures.a.id), 1, "Download-only calculations never advance the stored sequence");

    response = await clients.b.request("POST", "/api/monetisation/releve", body);
    status(response, 200, "Same beneficiary exported by the other Handler");
    mail = events.filter(event => event.type === "mail").at(-1);
    assert.equal(mail.to, fixtures.b.email);
    assert.ok(mail.text.includes("180,00 DH"), "The PDF email briefing uses the selected Handler's team total");
    assert.deepEqual(Buffer.from(mail.attachments[0].base64, "base64"), response.buffer);
    response = await clients.b.request("POST", "/api/monetisation/releve", { ...body, intervenant_id: fixtures.a.id });
    status(response, 200, "A Handler can be a beneficiary in the issuing Handler's team");
    mail = events.filter(event => event.type === "mail").at(-1);
    assert.ok(mail.text.includes(fixtures.a.publicId), "A Handler who is a beneficiary sees their own team-scoped statement");

    const mailCount = events.filter(event => event.type === "mail").length;
    response = await clients.a.request("GET", `/api/monetisation/releve?format=html&mode=custom&du=2020-01-01&au=2020-01-31&intervenant_id=${fixtures.shared.id}`);
    status(response, 200, "Legacy GET stays read-only");
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.equal(events.filter(event => event.type === "mail").length, mailCount, "Legacy GET never sends mail");

    const modeAck = new Promise(resolve => {
      const onMessage = message => {
        if (message.type === "smtp-mode-set") { server.off("message", onMessage); resolve(); }
      };
      server.on("message", onMessage);
    });
    server.send({ type: "smtp-mode", failed: true });
    await modeAck;
    const emailsAvantTelechargementSeul = events.filter(event => event.type === "mail").length;
    response = await clients.a.request("POST", "/api/monetisation/releve", { ...body, envoyer_email: false });
    status(response, 200, "Unchecked email option still downloads during SMTP outage");
    assert.equal(response.headers.get("x-releve-email"), "skipped");
    assert.equal(events.filter(event => event.type === "mail").length, emailsAvantTelechargementSeul);
    response = await clients.a.request("POST", "/api/monetisation/releve", body);
    status(response, 503, "SMTP failure is explicit");
    assert.equal(response.json.code, "RELEVE_EMAIL_FAILED");
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal(response.headers.get("x-releve-email"), null);
    assert.equal(response.headers.get("content-disposition"), null);
    assert.equal(await numeroReference(fixtures.a.id), 1, "A failed email never consumes the reference");
    assert.deepEqual(await snapshotBusiness(), before,
      "Exports must not alter lessons, payment fields, tariffs, history or create any document/delivery archive");
    assert.equal(events.some(event => event.type === "forbidden-write"), false, "No PDF, mail or outbox file is written");
    console.log("remuneration export: PASS (real HTTP/auth/PDF, CSRF/origin, roles, period/team isolation, optional email, exact emailed copy, SMTP failure, no business writes/archive)");
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise(resolve => server.once("exit", resolve));
      server.kill("SIGTERM");
      await Promise.race([exited, delay(5000)]);
      if (server.exitCode === null && server.signalCode === null) { server.kill("SIGKILL"); await exited; }
    }
    await fermerBaseDeDonnees().catch(() => {});
    const target = path.resolve(temporaryDirectory);
    if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith("sp-remuneration-export-")) {
      throw new Error("Refusing cleanup outside the owned temporary test directory");
    }
    fs.rmSync(target, { recursive: true, force: true });
    if (process.exitCode && stderr) console.error(stderr);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
