/*
 * Integration test for the operational privacy boundary between two Handlers.
 *
 * It deliberately owns its temporary SQLite database instead of accepting a
 * caller-supplied path, so it can never alter a development or production
 * database.  It starts the real HTTP server and exercises authenticated routes
 * with two independent session cookies.
 *
 * Run:
 *   node scripts/multi-handler-isolation.test.js
 */
const assert = require("assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const bcrypt = require("bcryptjs");

const root = path.join(__dirname, "..");
const testId = crypto.randomUUID();
const databasePath = path.join(os.tmpdir(), `sp-multi-handler-${testId}.db`);
const sessionSecret = crypto.randomBytes(48).toString("hex");
const auditSecret = crypto.randomBytes(48).toString("hex");

// The DB module resolves DATABASE_PATH during import, so set these before it
// is loaded. The generated path is known only to this test process.
process.env.NODE_ENV = "test";
process.env.DATABASE_PATH = databasePath;
process.env.SEED_DEMO_DATA = "";
process.env.SESSION_SECRET = sessionSecret;
process.env.AUDIT_SECRET = auditSecret;
process.env.PUSH_ENABLE_IN_MEMORY_REMINDERS = "false";
process.env.BACKUP_SEANCES_ENABLED = "false";

const {
  initialiserBaseDeDonnees,
  fermerBaseDeDonnees,
  run: executerSql,
} = require("../models/db");
const {
  listerMatieresHandler,
  mettreAJourTarifsMatieresHandler,
} = require("../models/tarification-matieres.model");

function assertStatus(response, expectedStatus, label) {
  assert.equal(
    response.status,
    expectedStatus,
    `${label}: statut attendu=${expectedStatus}, recu=${response.status}; reponse=${response.text}`
  );
}

function supprimerFichierTest() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${databasePath}${suffix}`, { force: true });
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

function attendre(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Responsive FullCalendar renders may replace an event between Puppeteer's
// lookup and its click. Re-query only when the click never reached the node.
async function cliquerEvenementCalendrier(page, selecteur, tactile) {
  for (let tentative = 0; tentative < 3; tentative += 1) {
    try {
      await page.waitForSelector(selecteur, { visible: true, timeout: 5000 });
      await page.$eval(selecteur, element => element.scrollIntoView({ block: "center" }));
      if (tactile) await page.tap(selecteur);
      else await page.click(selecteur);
      return;
    } catch (erreur) {
      if (!/detached from document|Node is either not clickable|failed to find element|Waiting for selector/i.test(erreur.message) || tentative === 2) throw erreur;
      await attendre(150);
    }
  }
}

async function obtenirPortLibre() {
  const serveur = net.createServer();

  await new Promise((resolve, reject) => {
    serveur.once("error", reject);
    serveur.listen(0, "127.0.0.1", resolve);
  });

  const adresse = serveur.address();
  const port = typeof adresse === "object" && adresse ? adresse.port : null;
  await new Promise((resolve, reject) => serveur.close((error) => (error ? reject(error) : resolve())));

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Impossible de reserver un port HTTP de test.");
  }

  return port;
}

class SessionClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
    this.csrfToken = "";
  }

  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  memoriserCookies(response) {
    const setCookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie")].filter(Boolean);

    for (const entry of setCookies) {
      const firstPart = String(entry || "").split(";", 1)[0];
      const separator = firstPart.indexOf("=");

      if (separator <= 0) {
        continue;
      }

      this.cookies.set(
        firstPart.slice(0, separator).trim(),
        firstPart.slice(separator + 1).trim()
      );
    }

    const csrfToken = response.headers.get("x-csrf-token");
    if (csrfToken) {
      this.csrfToken = csrfToken;
    }
  }

  async request(method, pathname, body = undefined, extraHeaders = {}) {
    const headers = {
      "x-requested-with": "XMLHttpRequest",
      ...extraHeaders,
    };
    const cookie = this.cookieHeader();

    if (cookie) {
      headers.cookie = cookie;
    }

    if (this.csrfToken && !["GET", "HEAD", "OPTIONS"].includes(method)) {
      headers["x-csrf-token"] = this.csrfToken;
    }

    let payload = body;
    if (body !== undefined && body !== null) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: payload,
      redirect: "manual",
    });
    this.memoriserCookies(response);

    const text = await response.text();
    let json = null;

    try {
      json = JSON.parse(text);
    } catch (error) {
      // The status assertion prints the raw body when a route unexpectedly
      // returns a non-JSON response.
    }

    return { status: response.status, text, json };
  }
}

async function attendreServeur(baseUrl) {
  for (let tentative = 0; tentative < 100; tentative += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return;
      }
    } catch (error) {
      // The child process is still booting.
    }

    await attendre(200);
  }

  throw new Error("Le serveur de test multi-Handler n'a pas demarre a temps.");
}

async function arreterServeur(serveur) {
  if (!serveur || serveur.exitCode !== null || serveur.signalCode !== null) {
    return;
  }

  const termine = new Promise((resolve) => serveur.once("exit", resolve));
  serveur.kill("SIGTERM");

  const resultat = await Promise.race([
    termine.then(() => "termine"),
    attendre(5000).then(() => "timeout"),
  ]);

  if (resultat === "timeout" && serveur.exitCode === null && serveur.signalCode === null) {
    serveur.kill("SIGKILL");
    await termine;
  }
}

async function creerHandler({ nom, email, motDePasse, publicId, roles = ["handler"] }) {
  const motDePasseHash = await bcrypt.hash(motDePasse, 12);
  const resultat = await executerSql(
    `
      INSERT INTO utilisateurs (
        nom,
        email,
        mot_de_passe,
        est_admin,
        acces_active,
        statut_compte,
        doit_changer_mot_de_passe,
        session_version,
        tarif_horaire,
        public_id
      )
      VALUES (?, ?, ?, ?, 1, 'active', 0, 1, 100, ?)
    `,
    [nom, email, motDePasseHash, roles.includes("super_admin") ? 1 : 0, publicId]
  );

  for (const role of roles) {
    await executerSql(
      `
        INSERT INTO utilisateur_roles (utilisateur_id, role, accorde_par)
        VALUES (?, ?, ?)
      `,
      [resultat.id, role, resultat.id]
    );
  }

  return resultat.id;
}

async function creerSeanceMonetisation({
  handlerId,
  intervenantId,
  marqueur,
  date,
  statut = "faite",
  estEssai = 0,
  tarifHoraire = 100,
}, executer = executerSql) {
  return executer(
    `
      INSERT INTO seances (
        titre, etudiant, parent, matiere, compte, est_essai, date,
        heure_debut, heure_fin, duree_minutes, statut_seance, prix,
        statut_paiement, cree_par, modifie_par, utilisateur_id,
        handler_id, intervenant_id, tarif_horaire_applique
      )
      VALUES (?, ?, '', 'Maths', 'Cours', ?, ?, '09:00', '10:00',
        60, ?, 0, 'non_payee', ?, ?, ?, ?, ?, ?)
    `,
    [
      `Maths - ${marqueur}`,
      marqueur,
      estEssai ? 1 : 0,
      date,
      statut,
      handlerId,
      handlerId,
      handlerId,
      handlerId,
      intervenantId,
      tarifHoraire,
    ]
  );
}

async function configurerTarifMaths(handlerId, intervenantIds, tarifHoraire = 100) {
  const matieres = await listerMatieresHandler(handlerId);
  const maths = matieres.find((matiere) => matiere.libelle === "Maths");
  assert.ok(maths?.id, "La matière Maths du Handler doit être initialisée.");
  await mettreAJourTarifsMatieresHandler(
    handlerId,
    intervenantIds.map((intervenantId) => ({
      intervenant_id: intervenantId,
      matiere_id: maths.id,
      tarif_horaire: tarifHoraire,
    })),
    new Date("1970-01-01T00:00:00.000Z")
  );
}

async function preparerBase() {
  await initialiserBaseDeDonnees();
  await executerSql(
    "INSERT INTO catalogue_options (type, valeur, tarif_horaire) VALUES ('compte', 'Cours', 0)"
  );

  const alphaId = await creerHandler({
    nom: "Handler Alpha Isolation",
    email: "handler-alpha-isolation@example.test",
    motDePasse: "Alpha!Handler2026",
    publicId: "HD-901",
    // Alpha represents the dual-role account: the standard Handler endpoint
    // must remain private even though the same identity is also SuperAdmin.
    roles: ["handler", "super_admin"],
  });
  const betaId = await creerHandler({
    nom: "Handler Beta Isolation",
    email: "handler-beta-isolation@example.test",
    motDePasse: "Beta!Handler2026",
    publicId: "HD-902",
  });
  const professeurAlphaId = await creerHandler({
    nom: "Professeur Alpha Isolation",
    email: "professeur-alpha-isolation@example.test",
    motDePasse: "Professeur!Alpha2026",
    publicId: "PR-901",
    roles: ["professeur"],
  });
  const professeurBravoId = await creerHandler({
    // Two realisateurs can legitimately have the same display name. The
    // monetary DTO and statement must still keep their totals separate.
    nom: "Professeur Alpha Isolation",
    email: "professeur-bravo-monetisation@example.test",
    motDePasse: "Professeur!Bravo2026",
    publicId: "PR-902",
    roles: ["professeur"],
  });

  await executerSql(
    `
      INSERT INTO rattachements_professeurs (
        handler_id,
        professeur_id,
        actif,
        cree_par
      )
      VALUES (?, ?, 1, ?)
    `,
    [alphaId, professeurAlphaId, alphaId]
  );
  await executerSql(
    `
      INSERT INTO rattachements_professeurs (
        handler_id,
        professeur_id,
        actif,
        cree_par
      )
      VALUES (?, ?, 1, ?)
    `,
    [alphaId, professeurBravoId, alphaId]
  );

  await configurerTarifMaths(alphaId, [alphaId, professeurAlphaId, professeurBravoId]);
  await configurerTarifMaths(betaId, [betaId]);

  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: alphaId,
    marqueur: "Handler monétisation",
    date: "2020-01-08",
    tarifHoraire: 80,
  });
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: professeurAlphaId,
    marqueur: "Professeur Alpha payante",
    date: "2020-01-10",
    tarifHoraire: 110,
  });
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: professeurAlphaId,
    marqueur: "Professeur Alpha gratuite",
    date: "2020-01-11",
    estEssai: 1,
    tarifHoraire: 110,
  });
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: professeurAlphaId,
    marqueur: "Professeur Alpha non faite",
    date: "2020-01-12",
    statut: "annulee",
    tarifHoraire: 110,
  });
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: professeurBravoId,
    marqueur: "Professeur homonyme payante",
    date: "2020-01-13",
    tarifHoraire: 150,
  });
  // Les séances historiques peuvent ne pas avoir de Réalisateur associé.
  // Elles ne doivent jamais générer de faux comptes sélectionnables dans la
  // monétisation à partir de leur propre identifiant de séance.
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: null,
    marqueur: "Historique sans réalisateur 1",
    date: "2020-02-20",
  });
  await creerSeanceMonetisation({
    handlerId: alphaId,
    intervenantId: null,
    marqueur: "Historique sans réalisateur 2",
    date: "2020-02-21",
  });
  // Cette séance appartient à un autre Handler : elle permet de vérifier que
  // `globale=1` agrège toutes les dates du périmètre courant, jamais celles
  // d'un autre espace.
  await creerSeanceMonetisation({
    handlerId: betaId,
    intervenantId: betaId,
    marqueur: "Handler Beta historique",
    date: "2019-12-20",
    tarifHoraire: 120,
  });

  await fermerBaseDeDonnees();
  return { alphaId, betaId, professeurAlphaId, professeurBravoId };
}

function obtenirDateCentraleIso() {
  const parties = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Casablanca",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(new Date())
    .reduce((resultat, partie) => {
      if (partie.type !== "literal") {
        resultat[partie.type] = partie.value;
      }
      return resultat;
    }, {});

  return `${parties.year}-${parties.month}-${parties.day}`;
}

function donneesSeance(marker, date, heureDebut) {
  return {
    etudiant: `Eleve ${marker}`,
    parent: "",
    matiere: "Maths",
    compte: "Cours",
    est_essai: false,
    date,
    heure_debut: heureDebut,
    duree_minutes: 60,
    statut_seance: "planifiee",
    description: `Session privee ${marker}`,
  };
}

function donneesDisponibilite(date, heureDebut, heureFin) {
  return {
    type: "ponctuelle",
    date,
    heure_debut: heureDebut,
    heure_fin: heureFin,
  };
}

function verifierCollectionScopee(elements, { handlerId, intervenantId, idAttendu, label }) {
  assert.ok(Array.isArray(elements), `${label}: une collection est attendue.`);
  assert.ok(
    elements.some((element) => Number(element.id) === Number(idAttendu)),
    `${label}: la ressource propre au Handler doit etre presente.`
  );
  assert.ok(
    elements.every((element) => Number(element.handler_id) === Number(handlerId)),
    `${label}: aucune ressource d'un autre Handler ne doit etre renvoyee.`
  );

  if (intervenantId) {
    assert.ok(
      elements.every((element) => Number(element.intervenant_id) === Number(intervenantId)),
      `${label}: aucune ressource d'un autre intervenant ne doit etre renvoyee.`
    );
  }
}

async function connecter(client, email, motDePasse, label, roleAttendu = "handler") {
  const response = await client.request("POST", "/api/auth/login", {
    username: email,
    mot_de_passe: motDePasse,
  });
  assertStatus(response, 200, `${label} connexion`);
  assert.ok(
    response.json?.scope?.roles?.includes(roleAttendu),
    `${label} doit avoir le role ${roleAttendu}.`
  );
  assert.ok(client.csrfToken, `${label} doit recevoir un jeton CSRF.`);
}

async function run() {
  let serveur = null;
  let baseComplementaire = null;
  let stderr = "";

  try {
    const { alphaId, betaId, professeurAlphaId, professeurBravoId } = await preparerBase();
    const port = await obtenirPortLibre();
    const baseUrl = `http://127.0.0.1:${port}`;

    serveur = spawn("node", ["app.js"], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        DATABASE_PATH: databasePath,
        NODE_ENV: "test",
        SEED_DEMO_DATA: "",
        SESSION_SECRET: sessionSecret,
        AUDIT_SECRET: auditSecret,
        CENTRAL_CALENDAR_TIMEZONE: "Africa/Casablanca",
        PUSH_ENABLE_IN_MEMORY_REMINDERS: "false",
        BACKUP_SEANCES_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serveur.stdout.on("data", () => {});
    serveur.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    await attendreServeur(baseUrl);

    const alpha = new SessionClient(baseUrl);
    const beta = new SessionClient(baseUrl);
    const professeurAlpha = new SessionClient(baseUrl);

    // bcrypt truncates after 72 UTF-8 bytes. The login endpoint must reject
    // an overlong spelling even when its first bytes match a valid password.
    const clientMotDePasseTropLong = new SessionClient(baseUrl);
    let response = await clientMotDePasseTropLong.request("POST", "/api/auth/login", {
      username: "handler-alpha-isolation@example.test",
      mot_de_passe: `${"Alpha!Handler2026"}${"x".repeat(80)}`,
    });
    assertStatus(response, 400, "login refuse un mot de passe au-dela de la limite bcrypt");

    await connecter(alpha, "handler-alpha-isolation@example.test", "Alpha!Handler2026", "Alpha");
    await connecter(beta, "handler-beta-isolation@example.test", "Beta!Handler2026", "Beta");
    await connecter(
      professeurAlpha,
      "professeur-alpha-isolation@example.test",
      "Professeur!Alpha2026",
      "Professeur Alpha",
      "professeur"
    );

    // Monétisation : une plage personnalisée et plusieurs réalisateurs doivent
    // rester dans le scope Handler. Les noms sont les seuls libellés exposés à
    // l'interface ; les identifiants ne servent qu'au filtrage interne.
    response = await alpha.request(
      "GET",
      `/api/monetisation?du=2020-01-01&au=2020-01-31&intervenant_id=${professeurAlphaId}&intervenant_id=${professeurBravoId}`
    );
    assertStatus(response, 200, "monétisation multi-réalisateurs sur période");
    assert.equal(response.json?.monetisation?.periode?.mode_selectionne, "custom");
    assert.deepEqual(
      response.json?.monetisation?.periode?.intervenant_ids,
      [professeurAlphaId, professeurBravoId],
      "La période doit mémoriser tous les réalisateurs demandés."
    );
    assert.equal(response.json?.monetisation?.montant_total, 260);
    assert.equal(Object.hasOwn(response.json.monetisation, "lignes"), false);
    assert.equal(response.json.monetisation.equipes.reduce((total, equipe) => total + equipe.nombre_seances, 0), 3);
    assert.deepEqual(
      response.json?.monetisation?.intervenants?.map((intervenant) => Number(intervenant.intervenant_id)).sort(
        (premier, second) => premier - second
      ),
      [professeurAlphaId, professeurBravoId],
      "Les totaux doivent contenir chaque réalisateur sélectionné, même sans séance dans la période."
    );
    assert.ok(
      response.json?.monetisation?.intervenants_disponibles?.every(
        (intervenant) => !/^(?:HD|PR)-/i.test(String(intervenant.nom || ""))
      ),
      "Le catalogue de monétisation ne doit pas afficher d'identifiant public dans les libellés."
    );
    assert.deepEqual(
      response.json?.monetisation?.intervenants_disponibles
        ?.map((intervenant) => Number(intervenant.intervenant_id))
        .sort((premier, second) => premier - second),
      [alphaId, professeurAlphaId, professeurBravoId].sort((premier, second) => premier - second),
      "Les séances historiques sans réalisateur ne doivent jamais créer de faux Réalisateurs sélectionnables."
    );

    response = await alpha.request(
      "GET",
      `/api/monetisation/releve?format=html&du=2020-01-01&au=2020-01-31&intervenant_id=${professeurAlphaId}&intervenant_id=${professeurBravoId}`
    );
    assertStatus(response, 200, "relevé multi-réalisateurs sur période");
    assert.match(response.text, /Réalisateurs inclus/);
    assert.match(response.text, /Professeur Alpha Isolation/);
    assert.doesNotMatch(response.text, /PR-901/);
    const recapitulatif = response.text.match(
      /<section class="report-section">\s*<h2>Résumé par réalisateur<\/h2>[\s\S]*?<\/section>/
    )?.[0];
    assert.ok(recapitulatif, "Le relevé doit contenir le récapitulatif par réalisateur.");
    assert.match(
      recapitulatif,
      /<td>Professeur Alpha Isolation<\/td>\s*<td>1<\/td>\s*<td>1<\/td>\s*<td class="amount-cell">110 dh<\/td>/,
      "Le premier homonyme doit conserver son total propre."
    );
    assert.match(
      recapitulatif,
      /<td>Professeur Alpha Isolation<\/td>\s*<td>1<\/td>\s*<td>0<\/td>\s*<td class="amount-cell">150 dh<\/td>/,
      "Le second homonyme doit conserver son total propre."
    );

    response = await alpha.request(
      "GET",
      "/api/monetisation/releve?format=html&mois=2020-01&compte=Professeur%20Alpha%20Isolation"
    );
    assertStatus(response, 200, "compatibilité relevé par ancien libellé de compte");
    assert.match(response.text, /Professeur Alpha Isolation/);

    response = await alpha.request("GET", "/api/monetisation?intervenant_id=invalide");
    assertStatus(response, 400, "validation identifiant réalisateur monétisation");

    for (const client of [alpha, professeurAlpha]) {
      for (const query of ["", "?globale=1", "?du=2020-01-01&au=2020-01-31"]) {
        response = await client.request("GET", "/api/statistiques" + query);
        assertStatus(response, 404, "API Statistiques retirée");
      }
    }

    // A Handler must not create a session inside a second Handler's space,
    // and the retired availability-rules API is closed to every Handler.
    response = await alpha.request("POST", "/api/seances", {
      ...donneesSeance("alpha-cross-write", "2035-01-13", "08:00"),
      handler_id: betaId,
      intervenant_id: betaId,
    });
    assertStatus(response, 404, "ecriture croisee de seance");

    response = await alpha.request("POST", "/api/disponibilites/regles", {
      ...donneesDisponibilite("2035-01-13", "08:00", "09:00"),
      handler_id: betaId,
      intervenant_id: betaId,
    });
    assertStatus(response, 403, "Handler cannot write retired availability rule");
    assert.equal(response.json?.code, "HANDLER_UNAVAILABILITY_FORBIDDEN");

    response = await alpha.request("POST", "/api/seances", {
      ...donneesSeance("alpha-privee", "2035-01-13", "10:00"),
      intervenant_id: alphaId,
    });
    assertStatus(response, 201, "creation seance Alpha");
    const alphaSeanceId = Number(response.json?.seance?.id);
    assert.ok(alphaSeanceId > 0, "La seance Alpha doit avoir un identifiant.");

    // Le flux "Aujourd'hui" repose sur la même lecture privée que le reste
    // de l'interface. On crée deux séances à la date centrale du jour : une
    // du Handler et une de son professeur, afin de verrouiller le contrat
    // voulu dans la liste front (qui ne fait ensuite qu'un filtre de date).
    const dateAujourdhui = obtenirDateCentraleIso();
    response = await alpha.request("POST", "/api/seances", {
      ...donneesSeance("aujourdhui-handler-alpha", dateAujourdhui, "08:00"),
      intervenant_id: alphaId,
    });
    assertStatus(response, 201, "creation seance Aujourd'hui Handler Alpha");
    const seanceAujourdhuiHandlerId = Number(response.json?.seance?.id);

    response = await alpha.request("POST", "/api/seances", {
      ...donneesSeance("aujourdhui-professeur-alpha", dateAujourdhui, "10:00"),
      intervenant_id: professeurAlphaId,
    });
    assertStatus(response, 201, "creation seance Aujourd'hui Professeur Alpha");
    const seanceAujourdhuiProfesseurId = Number(response.json?.seance?.id);

    response = await alpha.request("GET", "/api/seances");
    assertStatus(response, 200, "lecture Aujourd'hui Handler Alpha");
    assert.ok(
      response.json?.seances?.some(
        (seance) => Number(seance.id) === seanceAujourdhuiHandlerId
      ),
      "Le Handler doit recevoir sa propre séance d'aujourd'hui."
    );
    assert.ok(
      response.json?.seances?.some(
        (seance) => Number(seance.id) === seanceAujourdhuiProfesseurId
      ),
      "Le Handler doit recevoir la séance d'aujourd'hui de son professeur."
    );

    response = await professeurAlpha.request("GET", "/api/seances");
    assertStatus(response, 200, "lecture Aujourd'hui Professeur Alpha");
    assert.ok(
      response.json?.seances?.some(
        (seance) => Number(seance.id) === seanceAujourdhuiProfesseurId
      ),
      "Le professeur doit recevoir sa propre séance d'aujourd'hui."
    );
    assert.ok(
      !response.json?.seances?.some(
        (seance) => Number(seance.id) === seanceAujourdhuiHandlerId
      ),
      "Le professeur ne doit jamais recevoir la séance du Handler."
    );
    assert.ok(
      response.json?.seances?.every(
        (seance) => Number(seance.intervenant_id) === professeurAlphaId
      ),
      "Le professeur ne doit recevoir que ses propres séances."
    );

    response = await beta.request("POST", "/api/seances", {
      ...donneesSeance("beta-privee", "2035-01-13", "10:00"),
      intervenant_id: betaId,
    });
    assertStatus(response, 201, "creation seance Beta");
    const betaSeanceId = Number(response.json?.seance?.id);
    assert.ok(betaSeanceId > 0, "La seance Beta doit avoir un identifiant.");

    // Professor declarations remain personal. The Handler receives their
    // blocks through the dedicated central-calendar projection, never through
    // the management endpoints.
    response = await professeurAlpha.request("POST", "/api/indisponibilites", {
      date: "2035-01-14",
      heure_debut: "09:00",
      heure_fin: "10:00",
      jour_complet: false,
    });
    assertStatus(response, 201, "creation indisponibilite Professeur Alpha");
    const alphaIndisponibiliteId = Number(response.json?.indisponibilite?.id);
    assert.ok(alphaIndisponibiliteId > 0, "L'indisponibilite Professeur Alpha doit avoir un identifiant.");

    response = await alpha.request("GET", "/api/seances");
    assertStatus(response, 200, "lecture seances Alpha");
    verifierCollectionScopee(response.json?.seances, {
      handlerId: alphaId,
      intervenantId: null,
      idAttendu: alphaSeanceId,
      label: "lecture seances Alpha",
    });
    assert.ok(
      !response.json.seances.some((seance) => Number(seance.id) === betaSeanceId),
      "Alpha ne doit jamais recevoir la seance Beta."
    );

    response = await beta.request("GET", "/api/seances");
    assertStatus(response, 200, "lecture seances Beta");
    verifierCollectionScopee(response.json?.seances, {
      handlerId: betaId,
      intervenantId: null,
      idAttendu: betaSeanceId,
      label: "lecture seances Beta",
    });
    assert.ok(
      !response.json.seances.some((seance) => Number(seance.id) === alphaSeanceId),
      "Beta ne doit jamais recevoir la seance Alpha."
    );

    response = await alpha.request("GET", "/api/dashboard/indisponibilites");
    assertStatus(response, 200, "lecture projection indisponibilites Alpha");
    verifierCollectionScopee(response.json?.indisponibilites, {
      handlerId: alphaId,
      intervenantId: professeurAlphaId,
      idAttendu: alphaIndisponibiliteId,
      label: "lecture projection indisponibilites Alpha",
    });
    assert.ok(
      response.json.indisponibilites.every(
        (indisponibilite) => Number(indisponibilite.intervenant_id) !== alphaId
      ),
      "La projection Handler ne doit jamais inclure une indisponibilite personnelle du Handler."
    );

    response = await beta.request("GET", "/api/dashboard/indisponibilites");
    assertStatus(response, 200, "lecture projection indisponibilites Beta");
    assert.ok(
      !response.json.indisponibilites.some(
        (indisponibilite) => Number(indisponibilite.id) === alphaIndisponibiliteId
      ),
      "Beta ne doit jamais recevoir l'indisponibilite de l'equipe Alpha."
    );

    response = await beta.request("GET", `/api/seances/${alphaSeanceId}`);
    assertStatus(response, 404, "lecture directe seance Alpha par Beta");

    response = await beta.request("GET", "/api/indisponibilites");
    assertStatus(response, 200, "Handler Beta reads only personal unavailability management API");
    assert.deepEqual(response.json?.indisponibilites, []);
    response = await beta.request("GET", "/api/disponibilites/regles");
    assertStatus(response, 403, "Handler Beta cannot read retired availability rules");
    assert.equal(response.json?.code, "HANDLER_UNAVAILABILITY_FORBIDDEN");

    // The Admin API must enforce the same Professor-only rule as the UI. A
    // crafted request cannot toggle a Handler's now-removed menu flag.
    response = await alpha.request("PATCH", "/api/admin/unavailability-access", {
      utilisateur_id: betaId,
      peut_voir_indisponibilites: true,
      mot_de_passe_actuel: "Alpha!Handler2026",
    });
    assertStatus(response, 400, "Admin cannot configure unavailability access for Handler Beta");
    assert.equal(response.json?.code, "PROFESSOR_UNAVAILABILITY_TARGET_REQUIRED");

    // Read-only status must apply to every proposal mutation, including the
    // Handler-only acceptance paths that historically did not carry the
    // generic write guard.
    response = await alpha.request("PATCH", "/api/admin/read-only", {
      utilisateur_id: betaId,
      mode_lecture_seule: true,
      mot_de_passe_actuel: "Alpha!Handler2026",
    });
    assertStatus(response, 200, "passage Beta en lecture seule");
    for (const [method, route] of [
      ["PUT", "/api/propositions-seances/999999"],
      ["POST", "/api/propositions-seances/999999/accepter"],
      ["POST", "/api/propositions-seances/999999/refuser"],
    ]) {
      response = await beta.request(method, route, method === "PUT" ? {} : undefined);
      assertStatus(response, 403, `proposition bloquee en lecture seule (${method} ${route})`);
      assert.equal(response.json?.code, "READ_ONLY_ACCOUNT");
    }
    response = await alpha.request("PATCH", "/api/admin/read-only", {
      utilisateur_id: betaId,
      mode_lecture_seule: false,
      mot_de_passe_actuel: "Alpha!Handler2026",
    });
    assertStatus(response, 200, "retour Beta en ecriture");

    // Account requests use the same team boundary. Beta can neither list nor
    // decide a Professor request addressed to Alpha, even by altering the URL.
    response = await alpha.request("POST", "/api/account-lifecycle/requests", {
      nom: "Professeur Alpha Lifecycle",
      email: "professeur-alpha-lifecycle@example.test",
      role: "professeur",
      handler_public_id: "HD-901",
    });
    assertStatus(response, 202, "demande de professeur Alpha");

    response = await alpha.request("GET", "/api/account-lifecycle/requests");
    assertStatus(response, 200, "liste demandes Alpha");
    const demandeAlpha = response.json?.demandes?.find(
      (demande) => demande.email === "professeur-alpha-lifecycle@example.test"
    );
    assert.ok(demandeAlpha?.id, "Alpha doit retrouver la demande de son equipe.");

    response = await beta.request("GET", "/api/account-lifecycle/requests");
    assertStatus(response, 200, "liste demandes Beta");
    assert.ok(
      !response.json?.demandes?.some((demande) => Number(demande.id) === Number(demandeAlpha.id)),
      "Beta ne doit jamais recevoir la demande destinee a Alpha."
    );

    response = await beta.request(
      "POST",
      `/api/account-lifecycle/requests/${demandeAlpha.id}/approve`
    );
    assertStatus(response, 404, "approbation croisee de demande");

    response = await alpha.request(
      "POST",
      `/api/account-lifecycle/requests/${demandeAlpha.id}/approve`
    );
    assertStatus(response, 201, "approbation demande Alpha");

    // A Handler request remains invisible in the operational Handler view;
    // the same dual-role identity can process it only through Administration.
    response = await alpha.request("POST", "/api/account-lifecycle/requests", {
      nom: "Handler Platform Lifecycle",
      email: "handler-platform-lifecycle@example.test",
      role: "handler",
    });
    assertStatus(response, 202, "demande Handler plateforme");

    response = await alpha.request("GET", "/api/account-lifecycle/requests");
    assertStatus(response, 200, "vue Handler apres demande plateforme");
    assert.ok(
      !response.json?.demandes?.some(
        (demande) => demande.email === "handler-platform-lifecycle@example.test"
      ),
      "Une demande Handler ne doit pas apparaitre dans l'espace Handler operationnel."
    );

    response = await alpha.request("GET", "/api/admin/account-requests");
    assertStatus(response, 200, "vue demandes SuperAdmin");
    const demandeHandler = response.json?.demandes?.find(
      (demande) => demande.email === "handler-platform-lifecycle@example.test"
    );
    assert.ok(demandeHandler?.id, "Le SuperAdmin doit voir la demande Handler globale.");

    response = await alpha.request(
      "POST",
      `/api/admin/account-requests/${demandeHandler.id}/approve`
    );
    assertStatus(response, 201, "approbation Handler par SuperAdmin");

    response = await alpha.request("GET", "/api/historique?limit=100");
    assertStatus(response, 200, "lecture historique Alpha");
    const alphaHistorique = response.json?.historique;
    assert.ok(Array.isArray(alphaHistorique) && alphaHistorique.length > 0, "Alpha doit voir son historique.");
    assert.ok(
      alphaHistorique.every((entree) => Number(entree.handler_id) === alphaId),
      "L'historique Alpha ne doit contenir aucune entree d'un autre Handler."
    );
    const entreeHistoriqueAlpha = alphaHistorique.find(
      (entree) => Number(entree.seance_id) === alphaSeanceId
    );
    assert.ok(entreeHistoriqueAlpha?.id, "La creation de seance Alpha doit etre auditee.");
    assert.ok(
      alphaHistorique.some(
        (entree) =>
          entree.action_type === "demande_compte_approuvee" &&
          Number(entree.details?.demande_id) === Number(demandeAlpha.id)
      ),
      "L'approbation d'une demande doit etre conservee dans l'historique d'Alpha."
    );

    response = await beta.request("GET", "/api/historique?limit=100");
    assertStatus(response, 200, "lecture historique Beta");
    const betaHistorique = response.json?.historique;
    assert.ok(Array.isArray(betaHistorique) && betaHistorique.length > 0, "Beta doit voir son historique.");
    assert.ok(
      betaHistorique.every((entree) => Number(entree.handler_id) === betaId),
      "L'historique Beta ne doit contenir aucune entree d'un autre Handler."
    );
    assert.ok(
      !betaHistorique.some((entree) => Number(entree.id) === Number(entreeHistoriqueAlpha.id)),
      "Beta ne doit jamais recevoir l'entree d'historique Alpha."
    );

    // The dual-role account stays in its Handler scope on the ordinary route.
    // It receives platform-wide history only after taking the dedicated,
    // SuperAdmin-protected administrative route.
    response = await alpha.request("GET", "/api/admin/history?limit=100");
    assertStatus(response, 200, "lecture historique global SuperAdmin Alpha");
    assert.ok(
      response.json?.historique?.some((entree) => Number(entree.seance_id) === betaSeanceId),
      "La vue Administration doit pouvoir consulter l'historique global."
    );

    response = await beta.request("GET", `/api/historique/${entreeHistoriqueAlpha.id}`);
    assertStatus(response, 404, "lecture directe historique Alpha par Beta");

    // A Handler can also realise sessions for another team. Revenue must be
    // separated by the originating Handler, without exposing that team's
    // other realisateurs. Use a separate period to preserve earlier fixtures.
    baseComplementaire = new (require("sqlite3").Database)(databasePath);
    const executerComplement = (sql, parametres) => new Promise((resolve, reject) => {
      baseComplementaire.run(sql, parametres, function (error) {
        if (error) reject(error);
        else resolve({ id: this.lastID });
      });
    });
    await executerComplement(
      "INSERT INTO rattachements_professeurs (handler_id, professeur_id, actif, cree_par) VALUES (?, ?, 1, ?)",
      [betaId, alphaId, betaId]
    );
    for (const seance of [
      { handlerId: alphaId, intervenantId: alphaId, marqueur: "Equipe propre personnel", tarifHoraire: 80 },
      { handlerId: alphaId, intervenantId: professeurAlphaId, marqueur: "Equipe propre professeur", tarifHoraire: 120 },
      { handlerId: betaId, intervenantId: alphaId, marqueur: "Equipe externe personnel", tarifHoraire: 170 },
      { handlerId: betaId, intervenantId: alphaId, marqueur: "Equipe externe essai", tarifHoraire: 170, estEssai: 1 },
      { handlerId: betaId, intervenantId: alphaId, marqueur: "Equipe externe annulee", tarifHoraire: 170, statut: "annulee" },
      { handlerId: betaId, intervenantId: betaId, marqueur: "Equipe externe confidentielle", tarifHoraire: 900 },
    ]) {
      await creerSeanceMonetisation({ ...seance, date: "2021-02-10" }, executerComplement);
    }
    const future = await creerSeanceMonetisation({
      handlerId: betaId, intervenantId: alphaId, marqueur: "Equipe externe future",
      date: "2999-02-10", statut: "planifiee", tarifHoraire: 170,
    }, executerComplement);
    response = await alpha.request("GET", "/api/monetisation?du=2021-02-01&au=2021-02-28");
    assertStatus(response, 200, "monétisation Handler membre d'une autre équipe");
    const monetisationEquipes = response.json.monetisation;
    assert.equal(monetisationEquipes.montant_total, 370);
    assert.equal(Object.hasOwn(monetisationEquipes, "lignes"), false);
    assert.equal(monetisationEquipes.equipes.reduce((total, equipe) => total + equipe.nombre_seances, 0), 4);
    const equipePropre = monetisationEquipes.equipes.find((equipe) => equipe.handler_id === alphaId);
    const equipeExterne = monetisationEquipes.equipes.find((equipe) => equipe.handler_id === betaId);
    assert.equal(monetisationEquipes.equipes.length, 2);
    assert.equal(equipePropre.handler_nom, "Handler Alpha Isolation");
    assert.equal(equipePropre.montant_total, 200);
    assert.equal(equipePropre.seances_facturables, 2);
    assert.equal(equipeExterne.handler_nom, "Handler Beta Isolation");
    assert.equal(equipeExterne.handler_public_id, "HD-902");
    assert.equal(equipeExterne.montant_total, 170);
    assert.equal(equipeExterne.seances_facturables, 1);
    assert.equal(equipeExterne.seances_essai_faites, 1);
    assert.equal(equipeExterne.nombre_seances, 2);

    response = await alpha.request("GET", `/api/monetisation?du=2021-02-01&au=2021-02-28&intervenant_id=${alphaId}`);
    assertStatus(response, 200, "filtre personnel garde les deux équipes");
    assert.equal(response.json.monetisation.montant_total, 250);
    assert.equal(response.json.monetisation.equipes.length, 2);
    response = await alpha.request("GET", `/api/monetisation?mode=global&intervenant_id=${alphaId}`);
    assertStatus(response, 200, "toutes les périodes excluent les séances futures");
    assert.equal(Object.hasOwn(response.json.monetisation, "lignes"), false);
    const avantSuppressionFuture = response.json.monetisation;
    await executerComplement("DELETE FROM seances WHERE id = ?", [future.id]);
    response = await alpha.request("GET", `/api/monetisation?mode=global&intervenant_id=${alphaId}`);
    assert.equal(response.json.monetisation.montant_total, avantSuppressionFuture.montant_total);
    assert.equal(response.json.monetisation.nombre_total_facturable, avantSuppressionFuture.nombre_total_facturable);
    assert.deepEqual(response.json.monetisation.equipes, avantSuppressionFuture.equipes, "Une séance future ne modifie aucun total réalisé par équipe.");

    response = await professeurAlpha.request("GET", "/api/monetisation?du=2021-02-01&au=2021-02-28");
    assertStatus(response, 200, "monétisation professeur reste personnelle");
    assert.equal(response.json.monetisation.montant_total, 120);
    assert.equal(response.json.monetisation.equipes.length, 1);
    response = await alpha.request("GET", "/api/monetisation?du=2021-03-01&au=2021-03-31");
    assertStatus(response, 200, "monétisation période vide");
    assert.equal(response.json.monetisation.montant_total, 0);
    assert.deepEqual(response.json.monetisation.equipes, []);

    if (process.env.SP_TEST_BROWSER === "1") {
      await executerComplement(
        "INSERT OR IGNORE INTO utilisateur_roles (utilisateur_id, role, accorde_par) VALUES (?, 'professeur', ?)",
        [alphaId, alphaId]
      );
      const dateCourante = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Casablanca", year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date());
      const seanceMenu = await creerSeanceMonetisation({
        handlerId: alphaId, intervenantId: alphaId, marqueur: "Séance menu contextuel",
        date: dateCourante, statut: "planifiee", tarifHoraire: 80,
      }, executerComplement);
      const seanceChevauchante = await creerSeanceMonetisation({
        handlerId: alphaId, intervenantId: professeurAlphaId, marqueur: "Séance concurrente menu",
        date: dateCourante, statut: "planifiee", tarifHoraire: 120,
      }, executerComplement);
      const indisponibiliteMenu = await executerComplement(
        `INSERT INTO indisponibilites (date, heure_debut, heure_fin, jour_complet, raison, cree_par, handler_id, intervenant_id)
         VALUES (?, '12:00', '13:00', 0, '', ?, ?, ?)`,
        [dateCourante, alphaId, alphaId, alphaId]
      );
      const browser = await require("puppeteer").launch({ headless: true });
      try {
        if (process.env.SP_TEST_SESSION_RATE === "1") {
          await require("./session-rate.browser.test")({
            browser, baseUrl, alpha, beta, professeurAlpha,
            alphaId, betaId, professeurAlphaId,
          });
          return;
        }
        const page = await browser.newPage();
        const erreurs = [];
        page.on("pageerror", (error) => erreurs.push(error.message));
        await browser.setCookie(...Array.from(alpha.cookies, ([name, value]) => ({ name, value, url: baseUrl })));
        await page.setViewport({ width: 1200, height: 1000 });
        // The app keeps its SSE connection open; networkidle0 never settles.
        const notificationPage = await browser.newPage();
        await notificationPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await notificationPage.goto(`${baseUrl}/?seance=${seanceMenu.id}`, { waitUntil: "domcontentloaded" });
        await notificationPage.waitForFunction(() => document.documentElement.dataset.appReady === "true");
        await notificationPage.waitForSelector('#detail-modal:not(.hidden)');
        assert.equal(await notificationPage.$eval('#detail-student', el => el.textContent), 'Séance menu contextuel', 'Push link opens the actual information dialog');
        assert.equal(new URL(notificationPage.url()).searchParams.has('seance'), false, 'Consumed notification does not reopen on refresh');
        const seanceCalendrier = `#calendar .fc-timegrid-col [data-seance-id="${seanceMenu.id}"]`;
        await notificationPage.waitForSelector(seanceCalendrier);
        const couleurInitiale = await notificationPage.$eval(seanceCalendrier, el => el.style.backgroundColor);
        await notificationPage.click("#edit-seance-button");
        await notificationPage.waitForSelector("#seance-intervenant:not(:disabled)");
        assert.deepEqual(await notificationPage.select("#seance-intervenant", String(professeurBravoId)), [String(professeurBravoId)]);
        assert.equal(await notificationPage.$eval("#seance-intervenant", el => el.value), String(professeurBravoId), "Choosing a performer must not reset the select");
        const reponseEdition = notificationPage.waitForResponse(r =>
          r.url().endsWith(`/api/seances/${seanceMenu.id}`) && r.request().method() === "PUT"
        );
        await notificationPage.click("#save-seance-button");
        const edition = await reponseEdition;
        assert.equal(edition.status(), 200, await edition.text());
        const sauvegardee = (await edition.json()).seance;
        assert.equal(sauvegardee.intervenant_id, professeurBravoId);
        await notificationPage.waitForSelector("#detail-modal:not(.hidden)");
        assert.equal(await notificationPage.$eval("#detail-account", el => el.textContent), sauvegardee.intervenant_nom);
        assert.notEqual(await notificationPage.$eval(seanceCalendrier, el => el.style.backgroundColor), couleurInitiale);
        const restauration = await alpha.request("PUT", `/api/seances/${seanceMenu.id}`, {
          ...JSON.parse(edition.request().postData()),
          intervenant_id: alphaId,
        });
        assertStatus(restauration, 200, "Restore the original performer after testing the edit");
        console.log("session reassignment: PASS (form, persisted performer, information and calendar color)");
        await notificationPage.close();
        const loginContext = await browser.createBrowserContext();
        const loginPage = await loginContext.newPage();
        await loginPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await loginPage.goto(`${baseUrl}/?seance=${seanceMenu.id}`, { waitUntil: 'domcontentloaded' });
        await loginPage.waitForFunction(() => document.documentElement.dataset.appReady === 'true');
        await loginPage.waitForSelector('#login-view:not(.hidden)');
        assert.equal(new URL(loginPage.url()).searchParams.get('seance'), String(seanceMenu.id));
        await loginPage.type('#login-username', 'handler-alpha-isolation@example.test');
        await loginPage.type('#login-password', 'Alpha!Handler2026');
        await loginPage.click('#login-button');
        await loginPage.waitForSelector('#detail-modal:not(.hidden)');
        assert.equal(await loginPage.$eval('#detail-student', el => el.textContent), 'Séance menu contextuel');
        await loginContext.close();
        console.log('push session details browser: PASS (phone information dialog, active session and deferred login)');
        if (process.env.SP_TEST_PUSH_LINK_ONLY === '1') return;
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => !document.querySelector('[data-section-target="monetisation"]').classList.contains("hidden"));
        // A second client changes the server while this calendar stays open.
        await page.click('#home-calendar-tab');
        await page.evaluate(() => document.querySelector('[data-calendar-mode="dashboard"]').click());
        await page.waitForSelector(`#calendar .fc-timegrid-col [data-seance-id="${seanceMenu.id}"]`, { visible: true });
        const liveTop = await page.$eval(`#calendar [data-seance-id="${seanceMenu.id}"]`, element => element.getBoundingClientRect().top - element.closest('.fc-timegrid-col').getBoundingClientRect().top);
        let liveResponse = await alpha.request('PATCH', `/api/seances/${seanceMenu.id}/horaire`, { date: dateCourante, heure_debut: '10:00' });
        assertStatus(liveResponse, 200, 'live move from another client');
        await page.waitForFunction((id, top) => {
          const element = document.querySelector(`#calendar [data-seance-id="${id}"]`);
          return element && element.getBoundingClientRect().top - element.closest('.fc-timegrid-col').getBoundingClientRect().top > top + 10;
        }, { timeout: 5000 }, seanceMenu.id, liveTop);
        liveResponse = await alpha.request('PATCH', `/api/seances/${seanceMenu.id}/horaire`, { date: dateCourante, heure_debut: '09:00' });
        assertStatus(liveResponse, 200, 'restore live fixture');
        const liveRestored = (id, top) => {
          const element = document.querySelector(`#calendar [data-seance-id="${id}"]`);
          return element && Math.abs(element.getBoundingClientRect().top - element.closest('.fc-timegrid-col').getBoundingClientRect().top - top) < 2;
        };
        await page.waitForFunction(liveRestored, { timeout: 5000 }, seanceMenu.id, liveTop);
        console.log('live calendar: PASS (second-client move visible without reload)');
        await page.setOfflineMode(true);
        await attendre(300);
        liveResponse = await alpha.request('PATCH', `/api/seances/${seanceMenu.id}/horaire`, { date: dateCourante, heure_debut: '10:00' });
        assertStatus(liveResponse, 200, 'mutation while other browser is offline');
        await page.setOfflineMode(false);
        await page.waitForFunction((id, top) => {
          const element = document.querySelector(`#calendar [data-seance-id="${id}"]`);
          return element && element.getBoundingClientRect().top - element.closest('.fc-timegrid-col').getBoundingClientRect().top > top + 10;
        }, { timeout: 10000 }, seanceMenu.id, liveTop);
        liveResponse = await alpha.request('PATCH', `/api/seances/${seanceMenu.id}/horaire`, { date: dateCourante, heure_debut: '09:00' });
        assertStatus(liveResponse, 200, 'restore offline fixture');
        await page.waitForFunction(liveRestored, { timeout: 5000 }, seanceMenu.id, liveTop);
        console.log('live reconnection: PASS (missed mutation caught without reload)');
        await page.evaluate(() => document.querySelector('[data-section-target="monetisation"]').click());
        await page.waitForFunction(() => document.querySelectorAll('#monetisation-report-accounts input').length > 0);
        await page.evaluate(() => {
          for (const [id, valeur] of [["monetisation-date-start", "2021-02-01"], ["monetisation-date-end", "2021-02-28"]]) {
            const champ = document.getElementById(id);
            champ.value = valeur;
            champ.dispatchEvent(new Event("change", { bubbles: true }));
          }
          document.getElementById("monetisation-filter-form").requestSubmit();
        });
        await page.waitForFunction(() => !document.getElementById("monetisation-results").hidden);
        assert.equal(await page.$$eval("#monetisation-totals-by-team article", (cartes) => cartes.length), 2);
        assert.match(await page.$eval("#monetisation-totals-by-team", (element) => element.textContent), /Handler Beta Isolation.*170/s);
        assert.equal(await page.$("#monetisation-details"), null);
        for (const largeur of [1200, 375, 320]) {
          await page.setViewport({ width: largeur, height: 1000 });
          assert.ok(await page.$eval("#monetisation-results", (element) => element.scrollWidth <= element.clientWidth + 1), `Monétisation sans débordement à ${largeur}px`);
        }
        assert.deepEqual(erreurs, [], "Aucune erreur JavaScript dans l'écran de monétisation");
        console.log("monetisation teams browser: PASS (PC, 375px, 320px)");

        for (const largeur of [1200, 375]) {
          await page.setViewport({ width: largeur, height: 1000, hasTouch: largeur < 600, isMobile: largeur < 600 });
          await page.waitForFunction(() => document.documentElement.dataset.appReady === "true");
          await page.evaluate(() => document.querySelector('[data-calendar-mode="dashboard"]').click());
          await page.waitForSelector("#calendar .fc-event-draggable");
          const clicSeance = async () => {
            const cible = `#calendar .fc-event-draggable[data-seance-id="${seanceMenu.id}"]`;
            await cliquerEvenementCalendrier(page, cible, largeur < 600);
            await page.waitForSelector("#seance-context-menu:not([hidden])");
          };
          await clicSeance();
          assert.deepEqual(await page.$$eval("#seance-context-menu button", (boutons) => boutons.map((bouton) => bouton.textContent)),
            ["Informations", "Dupliquer", "Répéter", "Supprimer"]);
          assert.ok(await page.$eval("#detail-modal", (element) => element.classList.contains("hidden")));
          assert.ok(await page.$eval("#seance-context-menu", (element) => {
            const rect = element.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
          }), `Menu dans l'écran à ${largeur}px`);
          await page.click('[data-action="information"]');
          await page.waitForSelector("#detail-modal:not(.hidden)");
          assert.deepEqual(await page.$$eval("#detail-modal .detail-actions button", (buttons) => buttons.map(button => button.textContent.trim())), ["Modifier", "Supprimer"]);
          assert.equal(await page.$eval("#detail-student", (element) => element.textContent), "Séance menu contextuel");
          await page.click('#detail-modal button[data-close-modal="detail-modal"]');
          await clicSeance();
          await page.select("#seance-context-menu select", String(seanceChevauchante.id));
          await page.click('#seance-context-menu [data-action="information"]');
          await page.waitForSelector("#detail-modal:not(.hidden)");
          await page.click('#edit-seance-button');
          await page.waitForSelector("#seance-modal:not(.hidden)");
          assert.equal(await page.$eval("#seance-form", (form) => form.dataset.mode), "modification");
          assert.equal(await page.$eval("#seance-id", (champ) => champ.value), String(seanceChevauchante.id));
          await page.click('#seance-modal button[data-close-modal="seance-modal"]');
          await clicSeance();
          await page.click('[data-action="dupliquer"]');
          await page.waitForSelector(".calendar-duplicate-ghost");
          assert.ok(await page.$eval("#seance-modal", (element) => element.classList.contains("hidden")));
          if (largeur < 721) {
            assert.equal(await page.evaluate(() => document.body.style.position), "fixed");
            await page.tap(".calendar-duplicate-cancel");
            assert.equal(await page.evaluate(() => document.body.style.position), "");
          } else await page.keyboard.press("Escape");
          assert.equal(await page.$(".calendar-duplicate-ghost"), null);
          await clicSeance();
          await page.click('[data-action="repeter"]');
          await page.waitForSelector("#repeat-session-modal:not(.hidden)");
          assert.equal(await page.$eval("#repeat-session-weeks", element => element.value), "1");
          assert.equal(await page.$$eval("#repeat-session-form input, #repeat-session-form select", champs => champs.length), 1);
          assert.ok(await page.$eval("#repeat-session-modal .modal-panel", element => element.getBoundingClientRect().width <= 340));
          await page.click('#repeat-session-modal button[data-close-modal="repeat-session-modal"]');
          await clicSeance();
          const confirmation = new Promise((resolve) => page.once("dialog", async (dialog) => {
            assert.equal(dialog.type(), "confirm");
            await dialog.dismiss();
            resolve();
          }));
          await page.click('[data-action="supprimer"]');
          await confirmation;
          await clicSeance();
          await page.keyboard.press("Escape");
          assert.ok(await page.$eval("#seance-context-menu", (element) => element.hidden));
          await clicSeance();
          await page.evaluate(() => document.querySelector('[data-calendar-mode="indisponibilites"]').click());
          await page.waitForSelector("#calendar .seance-display-only");
          assert.ok(await page.$eval("#seance-context-menu", (element) => element.hidden));
          assert.equal(await page.$$eval("#calendar .fc-event-draggable, #calendar .seance-display-only .fc-event-resizer", (elements) => elements.length), 0);
          const cible = `#calendar .seance-display-only[data-seance-id="${seanceMenu.id}"]`;
          await page.$eval(cible, (element) => element.scrollIntoView({ block: "center" }));
          if (largeur < 600) await page.tap(cible);
          else await page.click(cible);
          assert.ok(await page.evaluate(() => document.getElementById("seance-context-menu").hidden &&
            ["detail-modal", "seance-modal", "unavailability-detail-modal"].every((id) => document.getElementById(id).classList.contains("hidden"))));
        }
        assert.ok(seanceMenu.id);
        assert.deepEqual(erreurs, [], "Aucune erreur JavaScript lors des clics sur une séance");
        console.log("session context menu and display-only unavailability: PASS (PC, touch)");

        for (const largeur of [1200, 375]) {
          await page.setViewport({ width: largeur, height: 1000, hasTouch: largeur < 600, isMobile: largeur < 600 });
          await page.waitForFunction(() => document.documentElement.dataset.appReady === "true");
          for (const section of ["indisponibilites", "dashboard"]) {
            await page.evaluate((nom) => document.querySelector(`[data-calendar-mode="${nom}"]`).click(), section);
            if (section === "dashboard") await page.select("#dashboard-person-filter", String(alphaId));
            const calendrier = "#calendar";
            const cible = `${calendrier} [data-indisponibilite-id="${indisponibiliteMenu.id}"]`;
            await page.waitForSelector(cible);
            if (section === "dashboard") {
              assert.equal(await page.$$eval(`${cible} .fc-event-resizer`, (elements) => elements.length), 0);
              assert.ok(await page.$eval(cible, (element) => element.classList.contains("indisponibilite-display-only")));
              await page.$eval(cible, (element) => element.scrollIntoView({ block: "center" }));
              if (largeur < 600) await page.tap(cible);
              else await page.click(cible);
              assert.ok(await page.evaluate(() => document.getElementById("unavailability-context-menu").hidden &&
                ["unavailability-detail-modal", "seance-modal"].every((id) => document.getElementById(id).classList.contains("hidden"))));
              continue;
            }
            const clicIndisponibilite = async () => {
              try { await cliquerEvenementCalendrier(page, cible, largeur < 600); }
              catch (error) {
                console.log('Availability diagnostic', JSON.stringify(await page.evaluate(async () => ({
                  ids: [...document.querySelectorAll('#calendar [data-indisponibilite-id]')].map(el => el.dataset.indisponibiliteId),
                  modes: [...document.querySelectorAll('[data-calendar-mode]')].map(el => [el.dataset.calendarMode, el.className]),
                  notices: document.querySelector('#toast-container')?.textContent,
                  local: await (await import('/js/offline.js')).etatOffline(),
                  server: await fetch('/api/dashboard/indisponibilites').then(r => r.json()),
                }))));
                throw error;
              }
              await page.waitForSelector("#unavailability-context-menu:not([hidden])");
            };
            await clicIndisponibilite();
            assert.deepEqual(await page.$$eval("#unavailability-context-menu button", (boutons) => boutons.map((bouton) => bouton.textContent)),
              ["Dupliquer", "Supprimer"]);
            assert.ok(await page.$eval("#unavailability-detail-modal", (element) => element.classList.contains("hidden")));
            assert.equal(await page.$('#unavailability-context-menu [data-action="information"]'), null);
            assert.equal(await page.$("#unavailability-detail-created-at"), null);
            await page.click('#unavailability-context-menu [data-action="dupliquer"]');
            await page.waitForSelector(".calendar-duplicate-ghost");
            assert.ok(await page.$eval("#unavailability-detail-modal", element => element.classList.contains("hidden")));
            const destination = await page.evaluate((date, horaire) => {
              const col = document.querySelector(`#calendar .fc-timegrid-col[data-date="${date}"]`).getBoundingClientRect();
              const ligne = document.querySelector(`#calendar .fc-timegrid-slot-lane[data-time="${horaire}:00"]`).getBoundingClientRect();
              return { x: col.left + col.width / 2, y: ligne.top + ligne.height / 4 };
            }, dateCourante, largeur < 600 ? "14:30" : "14:00");
            const creationCopie = page.waitForResponse(r => r.url().endsWith("/api/indisponibilites") && r.request().method() === "POST");
            if (largeur < 600) {
              assert.equal(await page.evaluate(() => document.body.style.position), "fixed");
              const touch = await page.createCDPSession();
              await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ id: 1, x: destination.x, y: destination.y }] });
              await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            } else await page.mouse.click(destination.x, destination.y);
            const copie = await creationCopie;
            assert.equal(copie.status(), 201, await copie.text());
            const demande = JSON.parse(copie.request().postData());
            assert.equal(demande.heure_debut, largeur < 600 ? "14:30" : "14:00");
            assert.equal(demande.heure_fin, largeur < 600 ? "15:00" : "14:30");
            assert.equal(demande.jour_complet, 0);
            assert.equal(await page.evaluate(() => document.body.style.position), "");
            await page.waitForFunction(() => !document.querySelector(".calendar-duplicate-ghost"));
            await new Promise(resolve => setTimeout(resolve, 500));
            await clicIndisponibilite();
            const confirmation = new Promise((resolve) => page.once("dialog", async (dialog) => {
              await dialog.dismiss(); resolve();
            }));
            await page.click('#unavailability-context-menu [data-action="supprimer"]');
            await confirmation;
            await clicIndisponibilite();
            await page.keyboard.press("Escape");
            assert.ok(await page.$eval("#unavailability-context-menu", (element) => element.hidden));
          }
        }
        assert.deepEqual(erreurs, [], "Aucune erreur JavaScript lors des clics sur une indisponibilité");
        console.log("unavailability: editable in Indisponibilités, display-only in Dashboard: PASS (PC and touch)");

        // Repetition uses only a count; the server preserves source assignment.
        await page.evaluate(() => document.querySelector('[data-calendar-mode="dashboard"]').click());
        const cibleCopie = `#calendar [data-seance-id="${seanceMenu.id}"]`;
        await page.$eval(cibleCopie, (element) => element.scrollIntoView({ block: "center" }));
        await page.click(cibleCopie);
        await page.click('#seance-context-menu [data-action="repeter"]');
        await page.waitForSelector("#repeat-session-modal:not(.hidden)");
        const debutCopies = new Date(Date.parse(`${dateCourante}T12:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
        await page.$eval("#repeat-session-weeks", (champ) => {
          champ.value = "3";
          champ.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const reponseCopie = page.waitForResponse((response) => response.url().endsWith(`/api/seances/${seanceMenu.id}/repeter`) && response.request().method() === "POST");
        await page.click("#repeat-session-submit");
        const creation = await reponseCopie;
        assert.equal(creation.status(), 201, await creation.text());
        const demande = JSON.parse(creation.request().postData());
        assert.equal(demande.nombre_semaines, 3);
        assert.deepEqual(demande, { nombre_semaines: 3 });
        response = await alpha.request("GET", "/api/seances");
        const copies = response.json.seances.filter((seance) => seance.etudiant === "Séance menu contextuel" && seance.id !== seanceMenu.id);
        assert.equal(copies.length, 3);
        copies.forEach((copie, index) => {
          assert.equal(copie.date, new Date(Date.parse(`${debutCopies}T12:00:00Z`) + index * 7 * 86400000).toISOString().slice(0, 10));
          assert.equal(copie.heure_debut, "09:00");
          assert.equal(copie.duree_minutes, 60);
          assert.equal(copie.handler_id, alphaId);
          assert.equal(copie.intervenant_id, alphaId);
          assert.ok(!copie.est_essai);
        });
        assert.deepEqual(erreurs, [], "Aucune erreur lors de la duplication simplifiée");
        console.log("compact repetition dialog: PASS (three paid weekly copies)");
        // Raw SQL fixtures bypass the account-creation default; explicitly
        // enable this temporary account's public page for browser verification.
        await executerComplement("UPDATE utilisateurs SET calendrier_public_actif = 1 WHERE id = ?", [alphaId]);
        const publicPage = await browser.newPage();
        await publicPage.setViewport({ width: 390, height: 1000, hasTouch: true });
        const erreursPubliques = [];
        publicPage.on("pageerror", (error) => erreursPubliques.push(error.message));
        await publicPage.goto(`${baseUrl}/p/HD-901`, { waitUntil: "domcontentloaded" });
        await publicPage.waitForFunction(() => document.querySelector('[data-public-week="0"]')?.disabled === false);
        await publicPage.click('[data-public-week="0"]');
        const titrePublic = "#reservation-public-calendar .fc-toolbar-title";
        const semainePublique = await publicPage.$eval(titrePublic, (element) => element.textContent);
        const position = await publicPage.$eval(titrePublic, (element) => {
          const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        });
        await publicPage.mouse.move(position.x, position.y);
        await publicPage.mouse.wheel({ deltaX: 100 });
        await publicPage.waitForFunction((ancienne) => document.querySelector("#reservation-public-calendar .fc-toolbar-title").textContent !== ancienne, {}, semainePublique);
        assert.ok(await publicPage.$eval("#reservation-public-calendar .fc-next-button", (bouton) => bouton.disabled));
        await publicPage.mouse.wheel({ deltaX: -100 });
        await publicPage.waitForFunction((actuelle) => document.querySelector("#reservation-public-calendar .fc-toolbar-title").textContent === actuelle, {}, semainePublique);
        assert.ok(await publicPage.$eval("#reservation-public-calendar .fc-prev-button", (bouton) => bouton.disabled));
        assert.deepEqual(erreursPubliques, []);
        console.log("public calendar horizontal navigation: PASS (real page, two-week bounds)");
        if (process.env.SP_TEST_OFFLINE === "1") {
          await require('./offline-calendar.browser.test')({ browser, baseUrl, alpha, alphaId, date: dateCourante, sourceId: seanceMenu.id });
        }
      } finally {
        await browser.close();
      }
    }

    // Dedicated dates keep recurrence fixtures independent of revenue tests.
    const sourceRepetition = await creerSeanceMonetisation({ handlerId: alphaId, intervenantId: alphaId,
      marqueur: "Essai récurrent", date: "2045-06-06", estEssai: 1 }, executerComplement);
    const lireComplement = sql => new Promise((resolve, reject) => baseComplementaire.all(sql, (erreur, lignes) => erreur ? reject(erreur) : resolve(lignes)));
    await executerComplement(`INSERT INTO indisponibilites (date, heure_debut, heure_fin, jour_complet, raison, cree_par, handler_id, intervenant_id)
      VALUES ('2045-06-13', '08:00', '12:00', 0, 'Priorité répétition', ?, ?, ?)`, [alphaId, alphaId, alphaId]);
    response = await alpha.request("POST", `/api/seances/${sourceRepetition.id}/repeter`, { nombre_semaines: 3, est_essai: 1, intervenant_id: betaId });
    assertStatus(response, 201, "répétition prioritaire sur indisponibilités");
    assert.equal(response.json.seances.length, 3);
    assert.deepEqual(response.json.seances.map(s => s.date), ["2045-06-13", "2045-06-20", "2045-06-27"]);
    assert.ok(response.json.seances.every(s => !s.est_essai && Number(s.intervenant_id) === alphaId), "Copies payantes avec identité serveur");
    assert.deepEqual(await lireComplement(`SELECT heure_debut, heure_fin FROM indisponibilites WHERE date = '2045-06-13' AND intervenant_id = ${alphaId} ORDER BY heure_debut`),
      [{ heure_debut: "08:00", heure_fin: "09:00" }, { heure_debut: "10:00", heure_fin: "12:00" }]);
    response = await alpha.request("POST", `/api/seances/${sourceRepetition.id}/dupliquer`, { date: "2045-06-14", heure_debut: "11:00", est_essai: 1 });
    assertStatus(response, 201, "copie simple essai vers payante");
    assert.ok(!response.json.seance.est_essai);
    response = await alpha.request("POST", `/api/seances/${sourceRepetition.id}/dupliquer`, { date: "2045-06-13", heure_debut: "08:00" });
    assertStatus(response, 400, "copie fantôme ne force pas les indisponibilités");
    for (const nombre_semaines of [0, 53, 1.5]) {
      response = await alpha.request("POST", `/api/seances/${sourceRepetition.id}/repeter`, { nombre_semaines });
      assertStatus(response, 400, "compteur invalide");
    }
    response = await beta.request("POST", `/api/seances/${sourceRepetition.id}/repeter`, { nombre_semaines: 1 });
    assertStatus(response, 404, "répétition non autorisée d'une autre équipe");
    const sourceConflit = await creerSeanceMonetisation({ handlerId: alphaId, intervenantId: alphaId,
      marqueur: "Atomicité répétition", date: "2045-07-04" }, executerComplement);
    await creerSeanceMonetisation({ handlerId: alphaId, intervenantId: alphaId, marqueur: "Obstacle", date: "2045-07-18" }, executerComplement);
    await executerComplement(`INSERT INTO indisponibilites (date, heure_debut, heure_fin, jour_complet, raison, cree_par, handler_id, intervenant_id)
      VALUES ('2045-07-11', '08:00', '12:00', 0, 'Rollback', ?, ?, ?)`, [alphaId, alphaId, alphaId]);
    const avantConflit = await lireComplement("SELECT * FROM indisponibilites WHERE date = '2045-07-11'");
    response = await alpha.request("POST", `/api/seances/${sourceConflit.id}/repeter`, { nombre_semaines: 3 });
    assertStatus(response, 400, "autre séance conserve la priorité");
    assert.deepEqual(await lireComplement("SELECT * FROM indisponibilites WHERE date = '2045-07-11'"), avantConflit);
    assert.equal((await lireComplement("SELECT * FROM seances WHERE date = '2045-07-11'")).length, 0, "Aucune série partielle");
    console.log("paid duplicate/repeat: PASS (identity, unavailability split, conflict rollback, permissions, count)");
    console.log("multi-handler isolation test: PASS");
  } catch (error) {
    console.error("multi-handler isolation test: FAIL");
    console.error(error.stack || error.message || error);
    if (stderr.trim()) {
      console.error(stderr.trim());
    }
    process.exitCode = 1;
  } finally {
    if (baseComplementaire) {
      await new Promise((resolve, reject) => baseComplementaire.close((error) => error ? reject(error) : resolve()));
    }
    await arreterServeur(serveur).catch((error) => {
      console.error("Arret du serveur de test impossible:", error.message || error);
      process.exitCode = 1;
    });
    supprimerFichierTest();
  }
}

run();
