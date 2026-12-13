const puppeteer = require("puppeteer");
const {
  listerSeancesPourMonetisationScopees,
  listerToutesLesSeancesPourMonetisation,
} = require("../models/seance.model");
const {
  construireFiltreLectureSeances,
  scopePeutGererIntervenant,
} = require("../models/access-scope.model");
const { trouverUtilisateurParId } = require("../models/utilisateur.model");
const {
  convertirDateHeureZonneeEnInstant,
  convertirInstantEnDateHeureZonnee,
} = require("../utils/timezone");
const { CENTRAL_CALENDAR_TIMEZONE } = require("../config/public-reservation.config");
const { get, run } = require("../models/db");
const { construireHtmlReleveRemuneration } = require("../utils/remuneration-statement");
const { envoyerCopieReleveRemuneration } = require("../utils/remuneration-email");

const REGEX_MOIS_ISO = /^\d{4}-(0[1-9]|1[0-2])$/;
const REGEX_ANNEE_ISO = /^\d{4}$/;
const PDF_GENERATION_TIMEOUT_MS = Math.max(
  Number(process.env.PDF_GENERATION_TIMEOUT_MS) || 30000,
  5000
);
const PDF_GENERATION_MAX_CONCURRENT = Math.max(
  Math.min(Number(process.env.PDF_GENERATION_MAX_CONCURRENT) || 1, 3),
  1
);
const PDF_GENERATION_QUEUE_LIMIT = Math.max(
  Math.min(Number(process.env.PDF_GENERATION_QUEUE_LIMIT) || 5, 20),
  0
);
const PUPPETEER_DISABLE_SANDBOX = ["1", "true", "yes", "on"].includes(
  String(process.env.PUPPETEER_DISABLE_SANDBOX || "").trim().toLowerCase()
);
let generationsPdfActives = 0;
const fileAttentePdf = [];
const relevesRemunerationEnCours = new Set();
const referencesRelevesEnCours = new Set();

function formaterReferenceReleve(handlerId, handlerPublicId, numero) {
  const identifiant = String(handlerPublicId || `HD-${handlerId}`)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24) || `HD-${handlerId}`;
  return `REL-${identifiant}-${String(numero).padStart(5, "0")}`;
}

async function lireProchaineReferenceReleve(handlerId, handlerPublicId) {
  const compteur = await get(
    "SELECT dernier_numero FROM references_releves_remuneration WHERE handler_id = ?",
    [handlerId]
  );
  return formaterReferenceReleve(handlerId, handlerPublicId, Number(compteur?.dernier_numero || 0) + 1);
}

async function consommerReferenceReleve(handlerId) {
  await run(`
    INSERT INTO references_releves_remuneration (handler_id, dernier_numero, updated_at)
    VALUES (?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(handler_id) DO UPDATE SET
      dernier_numero = references_releves_remuneration.dernier_numero + 1,
      updated_at = CURRENT_TIMESTAMP
  `, [handlerId]);
}

function estHeureValide(heure) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(heure || ""));
}

function estHeureFinLegacyValide(heure) {
  return estHeureValide(heure) || heure === "24:00";
}

function convertirHeureEnMinutes(heure) {
  if (heure === "24:00") {
    return 24 * 60;
  }

  const [heures, minutes] = String(heure || "")
    .split(":")
    .map(Number);
  return heures * 60 + minutes;
}

function calculerDureeMinutes(seance) {
  if (Number.isFinite(Number(seance?.duree_minutes)) && Number(seance.duree_minutes) > 0) {
    return Number(seance.duree_minutes);
  }

  if (!estHeureValide(seance?.heure_debut) || !estHeureFinLegacyValide(seance?.heure_fin)) {
    return 0;
  }

  const difference = convertirHeureEnMinutes(seance.heure_fin) - convertirHeureEnMinutes(seance.heure_debut);
  return difference > 0 ? difference : 0;
}

function construireDateHeureLocale(date, heure) {
  if (!date || !estHeureFinLegacyValide(heure)) {
    return null;
  }

  return convertirDateHeureZonneeEnInstant(date, heure, CENTRAL_CALENDAR_TIMEZONE);
}

function calculerStatutMonetisation(seance) {
  if (!["planifiee", "reportee"].includes(seance?.statut_seance)) {
    return seance?.statut_seance || "";
  }

  const dateFin = construireDateHeureLocale(seance.date, seance.heure_fin);

  if (!dateFin) {
    return seance.statut_seance;
  }

  return dateFin.getTime() <= Date.now() ? "faite" : seance.statut_seance;
}

function estSeanceGratuiteMonetisation(seance) {
  return Number(seance?.est_essai) === 1 || seance?.est_essai === true;
}

function estSeanceFaiteMonetisation(seance) {
  return calculerStatutMonetisation(seance) === "faite";
}

function estSeanceRealiseePourReleve(seance, maintenant = Date.now()) {
  const fin = construireDateHeureLocale(seance?.date, seance?.heure_fin);
  return estSeanceFaiteMonetisation(seance) && fin !== null && fin.getTime() <= maintenant;
}

function estSeanceFacturableMonetisation(seance) {
  return estSeanceFaiteMonetisation(seance) && !estSeanceGratuiteMonetisation(seance);
}

function lireTarifHoraireValide(valeur) {
  // `Number(null)` vaut 0 en JavaScript. Une absence de snapshot ne doit donc
  // jamais être interprétée comme un tarif nul : elle doit laisser place au
  // tarif de repli des anciennes données.
  if (
    valeur === null ||
    valeur === undefined ||
    (typeof valeur === "string" && valeur.trim() === "")
  ) {
    return null;
  }

  const tarif = Number(valeur);
  return Number.isFinite(tarif) && tarif >= 0 ? tarif : null;
}

function obtenirTarifEffectifSeance(seance, tarifUnitaire) {
  const tarifSnapshot = lireTarifHoraireValide(seance?.tarif_horaire_applique);

  if (tarifSnapshot !== null) {
    return tarifSnapshot;
  }

  return lireTarifHoraireValide(tarifUnitaire) ?? 0;
}

function calculerMontantSeance(seance, tarifUnitaire) {
  const dureeMinutes = calculerDureeMinutes(seance);
  const tarifEffectif = obtenirTarifEffectifSeance(seance, tarifUnitaire);

  if (!dureeMinutes || !tarifEffectif) {
    return 0;
  }

  return (tarifEffectif * dureeMinutes) / 60;
}

function calculerMonetisationPourIntervenant(seances, cleIntervenant, tarifUnitaire) {
  const seancesDuCompte = seances.filter(
    (seance) => cleIntervenantMonetisation(seance) === cleIntervenant
  );
  const seancesFacturables = seancesDuCompte.filter(estSeanceFacturableMonetisation);
  const seancesEssaiFaites = seancesDuCompte.filter(
    (seance) => estSeanceFaiteMonetisation(seance) && estSeanceGratuiteMonetisation(seance)
  );
  const montantDu = seancesFacturables.reduce(
    (total, seance) => total + calculerMontantSeance(seance, tarifUnitaire),
    0
  );
  const tarifsHoraires = Array.from(
    new Set(
      seancesFacturables.map((seance) =>
        obtenirTarifEffectifSeance(seance, tarifUnitaire)
      )
    )
  ).sort((premierTarif, secondTarif) => premierTarif - secondTarif);

  return {
    // Conservé pour les consommateurs historiques. Les nouvelles interfaces
    // utilisent `tarifs_horaires`, car un même réalisateur peut désormais avoir
    // plusieurs tarifs appliqués sur une même période.
    tarif_unitaire: tarifUnitaire,
    tarifs_horaires: tarifsHoraires,
    seances_facturables: seancesFacturables.length,
    seances_essai_faites: seancesEssaiFaites.length,
    montant_du: montantDu,
  };
}

function normaliserCleCompte(valeur) {
  return String(valeur || "").trim().toLowerCase();
}

function normaliserIdentifiantIntervenant(valeur) {
  const identifiant = Number(valeur);
  return Number.isInteger(identifiant) && identifiant > 0 ? identifiant : null;
}

function cleIntervenantMonetisation(seance) {
  const intervenantId = normaliserIdentifiantIntervenant(seance?.intervenant_id);

  if (intervenantId) {
    return `intervenant:${intervenantId}`;
  }

  // Certaines séances historiques n'avaient pas encore de réalisateur. Elles
  // restent regroupées de façon stable, sans exposer d'identifiant technique.
  const compteHistorique = normaliserCleCompte(seance?.compte || seance?.intervenant_nom);
  return compteHistorique ? `historique:${compteHistorique}` : "historique:inconnu";
}

function extraireCleMoisSeance(seance) {
  const dateSeance = String(seance?.date || "").trim();
  const mois = dateSeance.slice(0, 7);
  return REGEX_MOIS_ISO.test(mois) ? mois : "";
}

function lireFiltreMoisMonetisation(valeur) {
  const texte = String(valeur || "").trim();

  if (!texte || texte.toLowerCase() === "all") {
    return {
      valeur: null,
      invalide: false,
    };
  }

  return {
    valeur: REGEX_MOIS_ISO.test(texte) ? texte : null,
    invalide: !REGEX_MOIS_ISO.test(texte),
  };
}

function lireModePeriodeMonetisation(valeur) {
  const texte = String(valeur || "").trim().toLowerCase();

  if (!texte) {
    return {
      valeur: "annual",
      invalide: false,
    };
  }

  if (["annual", "annuelle"].includes(texte)) {
    return {
      valeur: "annual",
      invalide: false,
    };
  }

  if (["global", "globale"].includes(texte)) {
    return {
      valeur: "global",
      invalide: false,
    };
  }

  if (["custom", "personnalisee", "personnalise"].includes(texte)) {
    return {
      valeur: "custom",
      invalide: false,
    };
  }

  return {
    valeur: null,
    invalide: true,
  };
}

function lireFiltreAnneeMonetisation(valeur) {
  const texte = String(valeur || "").trim();

  if (!texte) {
    return {
      valeur: null,
      invalide: false,
    };
  }

  return {
    valeur: REGEX_ANNEE_ISO.test(texte) ? texte : null,
    invalide: !REGEX_ANNEE_ISO.test(texte),
  };
}

function lireListeComptesMonetisation(valeur) {
  if (Array.isArray(valeur)) {
    return valeur
      .flatMap((element) => String(element || "").split(","))
      .map((element) => String(element || "").trim())
      .filter(Boolean);
  }

  return String(valeur || "")
    .split(",")
    .map((element) => element.trim())
    .filter(Boolean);
}

function lireListeIntervenantsMonetisation(valeur) {
  const valeurs = (Array.isArray(valeur) ? valeur : [valeur])
    .flatMap((element) => String(element ?? "").split(","))
    .map((element) => element.trim())
    .filter(Boolean);

  if (valeurs.length === 0) {
    return { valeur: [], invalide: false };
  }

  const identifiants = valeurs.map(normaliserIdentifiantIntervenant);

  if (identifiants.some((identifiant) => !identifiant)) {
    return { valeur: [], invalide: true };
  }

  return {
    valeur: Array.from(new Set(identifiants)),
    invalide: false,
  };
}

function lireFormatReleveMonetisation(valeur) {
  const texte = String(valeur || "").trim().toLowerCase();

  if (!texte) {
    return {
      valeur: "pdf",
      invalide: false,
    };
  }

  if (["pdf", "html"].includes(texte)) {
    return {
      valeur: texte,
      invalide: false,
    };
  }

  return {
    valeur: null,
    invalide: true,
  };
}

function libelleIntervenantMonetisation(seance) {
  const nom = String(seance?.intervenant_nom || "").trim();

  if (nom) {
    return nom;
  }

  const compteHistorique = String(seance?.compte || "").trim();
  return compteHistorique || "Intervenant à réconcilier";
}

function tarifIntervenantMonetisation(source = {}) {
  const tarifSnapshot = lireTarifHoraireValide(source?.tarif_horaire_applique);
  const tarifActuel = lireTarifHoraireValide(
    source?.intervenant_tarif_horaire ?? source?.tarif_horaire
  );

  if (tarifSnapshot !== null) {
    return tarifSnapshot;
  }

  return tarifActuel ?? 0;
}

function construireCatalogueIntervenantsMonetisation(seances = [], intervenantsAutorises = []) {
  const comptes = new Map();

  function ajouterIntervenant(source = {}) {
    // Une séance historique possède aussi un `id`, mais ce n'est jamais
    // l'identifiant d'un Réalisateur. Les intervenants autorisés reçoivent
    // explicitement `intervenant_id` juste avant cet appel.
    const identifiant = normaliserIdentifiantIntervenant(source?.intervenant_id);
    const nom = String(source?.intervenant_nom ?? source?.nom ?? "").trim();
    const cle = identifiant
      ? `intervenant:${identifiant}`
      : cleIntervenantMonetisation(source);

    if (!cle || comptes.has(cle)) {
      return;
    }

    comptes.set(cle, {
      cle,
      intervenant_id: identifiant,
      nom: nom || libelleIntervenantMonetisation(source),
      tarif_horaire: tarifIntervenantMonetisation(source),
    });
  }

  intervenantsAutorises.forEach((intervenant) => {
    ajouterIntervenant({
      ...intervenant,
      intervenant_id: intervenant?.id,
      intervenant_nom: intervenant?.nom,
      intervenant_tarif_horaire: intervenant?.tarif_horaire,
    });
  });

  for (const seance of seances) {
    const cle = cleIntervenantMonetisation(seance);
    const existant = comptes.get(cle);

    if (existant) {
      // Un tarif snapshot appliqué à une séance est la référence de calcul
      // historique la plus précise ; il prend donc le pas sur le tarif actuel.
      const tarifSnapshot = lireTarifHoraireValide(seance?.tarif_horaire_applique);
      if (tarifSnapshot !== null) {
        existant.tarif_horaire = tarifSnapshot;
      }
      continue;
    }

    ajouterIntervenant(seance);
  }

  const intervenants = Array.from(comptes.values()).sort(
    (premier, second) =>
      premier.nom.localeCompare(second.nom, "fr") ||
      Number(premier.intervenant_id || 0) - Number(second.intervenant_id || 0)
  );

  // `comptes` reste dans le DTO legacy. Son libellé est désormais toujours le
  // nom du réalisateur, jamais un identifiant public.
  return {
    intervenants,
    comptes: intervenants.map((intervenant) => ({
      valeur: intervenant.nom,
      cle: intervenant.cle,
      intervenant_id: intervenant.intervenant_id,
      tarif_horaire: intervenant.tarif_horaire,
    })),
    matieres: [],
  };
}

function normaliserSeancesPourMonetisationIntervenant(seances = []) {
  return seances.map((seance) => ({
    ...seance,
    // `compte` est conservé dans le DTO legacy pour ne pas casser l'UI, mais
    // désigne désormais l'intervenant et non une ancienne étiquette globale.
    compte: libelleIntervenantMonetisation(seance),
    cle_intervenant_monetisation: cleIntervenantMonetisation(seance),
  }));
}

function lireDateIso(valeur) {
  const texte = String(valeur || "").trim();

  if (!texte) {
    return { valeur: null, invalide: false };
  }

  const date = new Date(`${texte}T12:00:00Z`);
  const valide = /^\d{4}-\d{2}-\d{2}$/.test(texte) &&
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === texte;
  return { valeur: valide ? texte : null, invalide: !valide };
}

function filtrerSeancesParPlageDates(seances, du = null, au = null) {
  return seances.filter((seance) => {
    const date = String(seance?.date || "");
    return (!du || date >= du) && (!au || date <= au);
  });
}

function verifierContexteAnalyseGlobaleSuperAdmin(req) {
  if (
    req.scope?.estSuperAdmin !== true ||
    req.scope?.modeAnalyseGlobaleSuperAdmin !== true
  ) {
    throw creerErreurHttp(403, "Une analyse globale SuperAdmin est requise.");
  }
}

function lireFiltreIntervenantsMonetisation(req) {
  const valeur = req.query?.intervenant_id ?? req.query?.professeur_id;
  const filtre = lireListeIntervenantsMonetisation(valeur);

  if (filtre.invalide) {
    throw creerErreurHttp(400, "L'identifiant d'intervenant est invalide.");
  }

  return filtre.valeur;
}

async function listerIntervenantsAutorisesMonetisation(req) {
  if (req.modeMonetisationGlobaleSuperAdmin === true) {
    return [];
  }

  const identifiants = req.scope?.estHandler
    ? [
        normaliserIdentifiantIntervenant(req.scope?.utilisateurId),
        ...(Array.isArray(req.scope?.professeurIdsHandlerOwn)
          ? req.scope.professeurIdsHandlerOwn.map(normaliserIdentifiantIntervenant)
          : []),
      ]
    : [normaliserIdentifiantIntervenant(req.scope?.utilisateurId)];
  const idsUniques = Array.from(new Set(identifiants.filter(Boolean)));
  const utilisateurs = await Promise.all(idsUniques.map((identifiant) => trouverUtilisateurParId(identifiant)));

  return utilisateurs.filter(
    (utilisateur) =>
      utilisateur &&
      Number(utilisateur.acces_active) === 1 &&
      String(utilisateur.statut_compte || "active").toLowerCase() === "active"
  );
}

async function resoudreScopeMonetisation(req) {
  const intervenantIdsDemandes = lireFiltreIntervenantsMonetisation(req);

  if (req.modeMonetisationGlobaleSuperAdmin === true) {
    verifierContexteAnalyseGlobaleSuperAdmin(req);
    return {
      globaleSuperAdmin: true,
      intervenantIds: intervenantIdsDemandes,
    };
  }

  const scopeLecture = construireFiltreLectureSeances(req.scope);
  if (intervenantIdsDemandes.length === 0) {
    return { ...scopeLecture, intervenantIds: [] };
  }

  if (req.scope?.estHandler) {
    const handlerId = Number(req.scope.utilisateurId);
    const autorisations = await Promise.all(
      intervenantIdsDemandes.map((intervenantId) =>
        scopePeutGererIntervenant(req.scope, { handlerId, intervenantId })
      )
    );

    if (autorisations.some((autorise) => !autorise)) {
      throw creerErreurHttp(404, "Intervenant introuvable.");
    }

    // La requête SQL reste limitée à l'espace du Handler. Le sous-ensemble
    // multi-réalisateurs est filtré ensuite, sans concaténer d'IDs dans SQL.
    return { ...scopeLecture, intervenantIds: intervenantIdsDemandes };
  }

  if (
    intervenantIdsDemandes.some(
      (intervenantId) => Number(req.scope?.utilisateurId) !== intervenantId
    )
  ) {
    throw creerErreurHttp(404, "Intervenant introuvable.");
  }

  return { ...scopeLecture, intervenantIds: intervenantIdsDemandes };
}

function construireContexteMonetisation(seances, catalogue) {
  const comptesCatalogue = Array.isArray(catalogue?.comptes) ? catalogue.comptes : [];
  const comptesCatalogueParNom = new Map(
    comptesCatalogue.map((compte) => [
      String(compte?.cle || normaliserCleCompte(compte?.valeur)),
      compte,
    ])
  );
  const seancesVisibles = seances;
  const comptesVisibles = [];
  const comptesVisiblesParCle = new Set();

  function ajouterCompteVisible(nomCompte, seance = null) {
    const nomNormalise = String(nomCompte || "").trim();
    const cleCompte = seance
      ? cleIntervenantMonetisation(seance)
      : String(
          comptesCatalogue.find((compte) => String(compte?.valeur || "").trim() === nomNormalise)
            ?.cle || normaliserCleCompte(nomNormalise)
        );

    if (
      !cleCompte ||
      comptesVisiblesParCle.has(cleCompte)
    ) {
      return;
    }

    comptesVisiblesParCle.add(cleCompte);
    comptesVisibles.push({
      cle: cleCompte,
      nom: comptesCatalogueParNom.get(cleCompte)?.valeur || nomNormalise,
      intervenant_id: normaliserIdentifiantIntervenant(
        comptesCatalogueParNom.get(cleCompte)?.intervenant_id ?? seance?.intervenant_id
      ),
    });
  }

  comptesCatalogue.forEach((compte) => {
    ajouterCompteVisible(compte?.valeur, {
      intervenant_id: compte?.intervenant_id,
      compte: compte?.valeur,
    });
  });

  seancesVisibles.forEach((seance) => {
    ajouterCompteVisible(seance?.compte, seance);
  });

  return {
    comptesCatalogueParNom,
    seancesVisibles,
    comptesVisibles,
  };
}

function obtenirTarifUnitaireCompte(compteVisible, comptesCatalogueParNom) {
  const compteCatalogue = comptesCatalogueParNom.get(compteVisible.cle);
  return lireTarifHoraireValide(compteCatalogue?.tarif_horaire) ?? 0;
}

function listerMoisDisponibles(seances) {
  return Array.from(
    new Set(seances.map((seance) => extraireCleMoisSeance(seance)).filter(Boolean))
  ).sort((premierMois, secondMois) => secondMois.localeCompare(premierMois));
}

function listerAnneesDisponibles(seances) {
  return Array.from(
    new Set(
      seances
        .map((seance) => extraireCleMoisSeance(seance))
        .filter(Boolean)
        .map((mois) => mois.slice(0, 4))
    )
  ).sort((premiereAnnee, secondeAnnee) => secondeAnnee.localeCompare(premiereAnnee));
}

function filtrerSeancesParMois(seances, moisIso) {
  if (!moisIso) {
    return seances;
  }

  return seances.filter((seance) => extraireCleMoisSeance(seance) === moisIso);
}

function filtrerSeancesParAnnee(seances, anneeIso) {
  if (!anneeIso) {
    return seances;
  }

  return seances.filter((seance) => extraireCleMoisSeance(seance).startsWith(`${anneeIso}-`));
}

function trierSeancesParDateEtHeure(premiereSeance, secondeSeance) {
  const comparaisonDate = String(premiereSeance?.date || "").localeCompare(String(secondeSeance?.date || ""));

  if (comparaisonDate !== 0) {
    return comparaisonDate;
  }

  const comparaisonHeure = String(premiereSeance?.heure_debut || "").localeCompare(
    String(secondeSeance?.heure_debut || "")
  );

  if (comparaisonHeure !== 0) {
    return comparaisonHeure;
  }

  return Number(premiereSeance?.id || 0) - Number(secondeSeance?.id || 0);
}

function formaterMontantDh(montant) {
  const montantNormalise = Number(montant);
  const options = Number.isInteger(montantNormalise)
    ? { minimumFractionDigits: 0, maximumFractionDigits: 0 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 };

  return `${new Intl.NumberFormat("fr-FR", options).format(
    Number.isFinite(montantNormalise) ? montantNormalise : 0
  )} dh`;
}

function formaterDateReleve(dateIso) {
  if (!dateIso) {
    return "-";
  }

  const dateObjet = new Date(`${dateIso}T12:00:00`);
  return Number.isNaN(dateObjet.getTime())
    ? String(dateIso)
    : new Intl.DateTimeFormat("fr-FR", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(dateObjet);
}

function formaterMoisReleve(moisIso) {
  if (!REGEX_MOIS_ISO.test(String(moisIso || ""))) {
    return String(moisIso || "-");
  }

  const dateObjet = new Date(`${moisIso}-01T12:00:00`);
  const libelle = new Intl.DateTimeFormat("fr-FR", {
    month: "long",
    year: "numeric",
  }).format(dateObjet);

  return libelle.charAt(0).toUpperCase() + libelle.slice(1);
}

function formaterDateHeureGeneration(dateObjet = new Date()) {
  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(dateObjet);
}

function formaterPlageHoraire(seance) {
  const heureDebut = estHeureValide(seance?.heure_debut) ? seance.heure_debut : "--:--";
  const heureFin = estHeureFinLegacyValide(seance?.heure_fin) ? seance.heure_fin : "--:--";
  return `${heureDebut} - ${heureFin}`;
}

function echapperHtml(valeur) {
  return String(valeur ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normaliserNomFichier(valeur) {
  return String(valeur || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function construirePeriodeReleveMonetisation({
  filtreMois,
  modePeriode,
  filtreAnnee,
  filtreDu,
  filtreAu,
}) {
  if (filtreDu?.valeur || filtreAu?.valeur) {
    return {
      mode: "custom",
      mois: null,
      annee: null,
      du: filtreDu?.valeur || null,
      au: filtreAu?.valeur || null,
    };
  }

  if (filtreMois?.valeur) {
    return {
      mode: "monthly",
      mois: filtreMois.valeur,
      annee: filtreMois.valeur.slice(0, 4),
    };
  }

  if (modePeriode?.valeur === "global") {
    return {
      mode: "global",
      mois: null,
      annee: null,
    };
  }

  return {
    mode: "annual",
    mois: null,
    annee: filtreAnnee?.valeur || String(new Date().getFullYear()),
  };
}

function filtrerSeancesPourPeriodeReleveMonetisation(seances, periode) {
  if (periode.mode === "custom") {
    return filtrerSeancesParPlageDates(seances, periode.du, periode.au);
  }

  if (periode.mode === "global") {
    return seances;
  }

  if (periode.mode === "annual") {
    return filtrerSeancesParAnnee(seances, periode.annee);
  }

  return filtrerSeancesParMois(seances, periode.mois);
}

function formaterPeriodeReleveMonetisation(periode) {
  if (periode.mode === "custom") {
    const debut = formaterDateReleve(periode.du);
    const fin = formaterDateReleve(periode.au);
    return debut === fin ? debut : `${debut} — ${fin}`;
  }

  if (periode.mode === "global") {
    return "Vue globale";
  }

  if (periode.mode === "annual") {
    return String(periode.annee || "-");
  }

  return formaterMoisReleve(periode.mois);
}

function decrirePeriodeReleveMonetisation(periode) {
  if (periode.mode === "custom") {
    return `du ${formaterDateReleve(periode.du)} au ${formaterDateReleve(periode.au)}`;
  }

  if (periode.mode === "global") {
    return "de la vue globale";
  }

  if (periode.mode === "annual") {
    return `de l'année ${periode.annee}`;
  }

  return `du mois de ${formaterMoisReleve(periode.mois)}`;
}

function construireNomFichierReleveMonetisation(periode, suffixeComptes, extension = "html") {
  if (periode.mode === "custom") {
    return [
      "releve-monetisation",
      "periode",
      periode.du || "debut",
      periode.au || "fin",
      suffixeComptes || "realisateurs",
    ].join("-") + `.${extension}`;
  }

  if (periode.mode === "global") {
    return ["releve-monetisation", "globale", suffixeComptes || "comptes"].join("-") + `.${extension}`;
  }

  if (periode.mode === "annual") {
    return [
      "releve-monetisation",
      "annuelle",
      periode.annee || String(new Date().getFullYear()),
      suffixeComptes || "comptes",
    ].join("-") + `.${extension}`;
  }

  return [
    "releve-monetisation",
    "mensuelle",
    periode.mois || "mois",
    suffixeComptes || "comptes",
  ].join("-") + `.${extension}`;
}

function creerErreurHttp(status, message) {
  const erreur = new Error(message);
  erreur.status = status;
  return erreur;
}

function acquerirJetonGenerationPdf() {
  if (generationsPdfActives < PDF_GENERATION_MAX_CONCURRENT) {
    generationsPdfActives += 1;
    return Promise.resolve();
  }

  if (fileAttentePdf.length >= PDF_GENERATION_QUEUE_LIMIT) {
    throw creerErreurHttp(
      429,
      "Trop de relevés PDF sont déjà en cours. Réessayez dans quelques instants."
    );
  }

  return new Promise((resolve) => {
    fileAttentePdf.push(resolve);
  }).then(() => {
    generationsPdfActives += 1;
  });
}

function libererJetonGenerationPdf() {
  generationsPdfActives = Math.max(generationsPdfActives - 1, 0);
  const prochain = fileAttentePdf.shift();

  if (prochain) {
    prochain();
  }
}

function executerAvecTimeout(promesse, delaiMs, message) {
  let timeoutId = null;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(creerErreurHttp(504, message));
    }, delaiMs);
  });

  return Promise.race([promesse, timeout]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

async function genererPdfDepuisHtml(html, { pagination = false } = {}) {
  await acquerirJetonGenerationPdf();
  let navigateur = null;

  try {
    navigateur = await executerAvecTimeout(
      puppeteer.launch({
        headless: true,
        args: PUPPETEER_DISABLE_SANDBOX ? ["--no-sandbox", "--disable-setuid-sandbox"] : [],
      }),
      PDF_GENERATION_TIMEOUT_MS,
      "Le lancement du générateur PDF a pris trop de temps."
    );
    const page = await navigateur.newPage();
    page.setDefaultNavigationTimeout(PDF_GENERATION_TIMEOUT_MS);
    await executerAvecTimeout(
      page.setContent(html, {
        waitUntil: "networkidle0",
      }),
      PDF_GENERATION_TIMEOUT_MS,
      "La préparation du relevé PDF a pris trop de temps."
    );
    await page.emulateMediaType("screen");

    const pdf = await executerAvecTimeout(
      page.pdf({
        format: "A4",
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: pagination,
        ...(pagination ? {
          headerTemplate: "<span></span>",
          footerTemplate: '<div style="font-family:Arial,sans-serif;font-size:9px;color:#655e67;width:100%;text-align:right;padding:0 12mm;">Page <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
        } : {}),
        margin: {
          top: "0",
          right: "0",
          bottom: "0",
          left: "0",
        },
      }),
      PDF_GENERATION_TIMEOUT_MS,
      "La génération du relevé PDF a pris trop de temps."
    );

    return Buffer.from(pdf);
  } finally {
    if (navigateur) {
      await navigateur.close().catch(() => {});
    }
    libererJetonGenerationPdf();
  }
}

function construireHtmlReleveMonetisation({
  periode,
  comptesSelectionnes,
  lignes,
  totauxParCompte,
  montantTotal,
  dateGeneration,
}) {
  const libellePeriode = formaterPeriodeReleveMonetisation(periode);
  const descriptionPeriode = decrirePeriodeReleveMonetisation(periode);
  const lignesHtml = lignes.length
    ? lignes
        .map(
          (ligne) => `
            <tr>
              <td>${echapperHtml(formaterDateReleve(ligne.date))}</td>
              <td>${echapperHtml(formaterPlageHoraire(ligne))}</td>
              <td>${echapperHtml(ligne.compte)}</td>
              <td>${echapperHtml(ligne.etudiant || "-")}</td>
              <td>${echapperHtml(ligne.matiere || "-")}</td>
              <td>${echapperHtml(ligne.duree_label)}</td>
              <td class="amount-cell">
                ${
                  ligne.est_gratuite
                    ? "-"
                    : echapperHtml(formaterMontantDh(ligne.tarif_horaire))
                }
              </td>
              <td>
                <span class="badge ${ligne.est_gratuite ? "badge-free" : "badge-paid"}">
                  ${ligne.est_gratuite ? "Gratuite" : "Payante"}
                </span>
              </td>
              <td class="amount-cell">${echapperHtml(formaterMontantDh(ligne.montant))}</td>
            </tr>
          `
        )
        .join("")
    : `
      <tr>
        <td colspan="9" class="empty-row">
          Aucune séance faite pour les réalisateurs sélectionnés sur cette période.
        </td>
      </tr>
    `;
  const resumeComptesHtml = comptesSelectionnes
    .map((compte) => {
      const totalCompte = totauxParCompte[compte.cle] || {
        seances_facturables: 0,
        seances_gratuites: 0,
        montant_total: 0,
      };

      return `
        <tr>
          <td>${echapperHtml(compte.nom)}</td>
          <td>${totalCompte.seances_facturables}</td>
          <td>${totalCompte.seances_gratuites}</td>
          <td class="amount-cell">${echapperHtml(formaterMontantDh(totalCompte.montant_total))}</td>
        </tr>
      `;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <title>Relevé de monétisation ${echapperHtml(libellePeriode)}</title>
    <style>
      :root {
        color-scheme: light;
        --border: #d7e3f4;
        --border-strong: #bfd0e6;
        --text: #0f172a;
        --muted: #6b7a90;
        --surface-soft: #f8fbff;
        --accent: #0f766e;
        --accent-soft: #ecfdf5;
        --accent-strong: #115e59;
      }

      * {
        box-sizing: border-box;
      }

      @page {
        size: A4;
        margin: 10mm 10mm 12mm;
      }

      body {
        margin: 0;
        font-family: "Segoe UI", Arial, sans-serif;
        color: var(--text);
        background: #ffffff;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }

      .report-page {
        width: 100%;
      }

      .header {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 270px;
        align-items: start;
        gap: 20px;
        padding-bottom: 18px;
        border-bottom: 1px solid var(--border);
      }

      .title {
        margin: 0;
        max-width: 280px;
        font-size: 2.05rem;
        line-height: 1.05;
        letter-spacing: -0.03em;
        font-weight: 800;
      }

      .subtitle,
      .meta,
      .note {
        margin: 8px 0 0;
        color: var(--muted);
        line-height: 1.5;
        font-size: 0.9rem;
      }

      .meta-box {
        width: 100%;
        padding: 14px 16px;
        border: 1px solid var(--border);
        border-radius: 12px;
        background: var(--surface-soft);
      }

      .meta-item + .meta-item {
        margin-top: 10px;
      }

      .meta-label {
        display: block;
        margin-bottom: 4px;
        color: var(--muted);
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.05em;
        text-transform: uppercase;
      }

      .meta-value {
        display: block;
        font-size: 0.94rem;
        font-weight: 600;
      }

      .summary-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 12px;
        margin: 18px 0 22px;
      }

      .summary-card {
        min-height: 78px;
        padding: 14px 16px;
        border: 1px solid var(--border);
        border-radius: 12px;
        background: var(--surface-soft);
      }

      .summary-card span {
        display: block;
        color: var(--muted);
        font-size: 0.78rem;
        font-weight: 700;
        letter-spacing: 0.03em;
      }

      .summary-card strong {
        display: block;
        margin-top: 8px;
        font-size: 1.8rem;
        line-height: 1.05;
      }

      h2 {
        margin: 0 0 10px;
        font-size: 1.02rem;
        font-weight: 800;
      }

      .report-section + .report-section {
        margin-top: 20px;
      }

      table {
        width: 100%;
        border-collapse: collapse;
        table-layout: fixed;
      }

      th,
      td {
        padding: 10px 6px;
        border-bottom: 1px solid var(--border);
        text-align: left;
        vertical-align: top;
        word-break: break-word;
      }

      th {
        color: var(--muted);
        font-size: 0.66rem;
        font-weight: 800;
        letter-spacing: 0.05em;
        text-transform: uppercase;
      }

      td {
        font-size: 0.86rem;
      }

      .amount-cell {
        text-align: right;
        white-space: nowrap;
      }

      .summary-table th:nth-child(1),
      .summary-table td:nth-child(1) {
        width: 26%;
      }

      .summary-table th:nth-child(2),
      .summary-table td:nth-child(2),
      .summary-table th:nth-child(3),
      .summary-table td:nth-child(3) {
        width: 24%;
      }

      .summary-table th:nth-child(4),
      .summary-table td:nth-child(4) {
        width: 26%;
      }

      .details-table th:nth-child(1),
      .details-table td:nth-child(1) {
        width: 10%;
      }

      .details-table th:nth-child(2),
      .details-table td:nth-child(2) {
        width: 10%;
      }

      .details-table th:nth-child(3),
      .details-table td:nth-child(3) {
        width: 10%;
      }

      .details-table th:nth-child(4),
      .details-table td:nth-child(4) {
        width: 16%;
      }

      .details-table th:nth-child(5),
      .details-table td:nth-child(5) {
        width: 12%;
      }

      .details-table th:nth-child(6),
      .details-table td:nth-child(6) {
        width: 8%;
      }

      .details-table th:nth-child(7),
      .details-table td:nth-child(7) {
        width: 11%;
      }

      .details-table th:nth-child(8),
      .details-table td:nth-child(8) {
        width: 12%;
      }

      .details-table th:nth-child(9),
      .details-table td:nth-child(9) {
        width: 10%;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        min-height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        font-size: 0.66rem;
        font-weight: 700;
        white-space: nowrap;
      }

      .badge-free {
        color: #92400e;
        background: #fffbeb;
        border: 1px solid #fde68a;
      }

      .badge-paid {
        color: var(--accent-strong);
        background: var(--accent-soft);
        border: 1px solid #a7f3d0;
      }

      .empty-row {
        color: var(--muted);
        text-align: center;
        padding: 22px 12px;
      }

      .total-row td {
        font-weight: 800;
        border-bottom: 0;
        padding-top: 12px;
      }

      .footer {
        margin-top: 18px;
        padding-top: 14px;
        border-top: 1px solid var(--border);
      }

      @media print {
        body {
          padding: 0;
          background: #ffffff;
        }

        thead {
          display: table-header-group;
        }

        tr,
        .summary-grid,
        .report-section {
          break-inside: avoid;
        }
      }
    </style>
  </head>
  <body>
    <main class="report-page">
      <header class="header">
        <section>
          <h1 class="title">Relevé de monétisation</h1>
          <p class="subtitle">
            Facture détaillée ${echapperHtml(descriptionPeriode)}.
          </p>
          <p class="meta">
            Réalisateurs inclus : ${echapperHtml(comptesSelectionnes.map((compte) => compte.nom).join(", "))}
          </p>
        </section>

        <aside class="meta-box">
          <div class="meta-item">
            <span class="meta-label">Généré le</span>
            <span class="meta-value">${echapperHtml(formaterDateHeureGeneration(dateGeneration))}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Période</span>
            <span class="meta-value">${echapperHtml(libellePeriode)}</span>
          </div>
        </aside>
      </header>

      <section class="summary-grid">
        <article class="summary-card">
          <span>Période</span>
          <strong>${echapperHtml(libellePeriode)}</strong>
        </article>
        <article class="summary-card">
          <span>Nombre de réalisateurs</span>
          <strong>${comptesSelectionnes.length}</strong>
        </article>
        <article class="summary-card">
          <span>Montant total</span>
          <strong>${echapperHtml(formaterMontantDh(montantTotal))}</strong>
        </article>
      </section>

      <section class="report-section">
        <h2>Résumé par réalisateur</h2>
        <table class="summary-table">
          <thead>
            <tr>
              <th>Réalisateur</th>
              <th>Séances facturables</th>
              <th>Séances gratuites</th>
              <th class="amount-cell">Montant</th>
            </tr>
          </thead>
          <tbody>
            ${resumeComptesHtml}
          </tbody>
        </table>
      </section>

      <section class="report-section">
        <h2>Détail des séances</h2>
        <table class="details-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Horaire</th>
              <th>Réalisateur</th>
              <th>Étudiant</th>
              <th>Matière</th>
              <th>Durée</th>
              <th class="amount-cell">Tarif horaire</th>
              <th>Type</th>
              <th class="amount-cell">Prix</th>
            </tr>
          </thead>
          <tbody>
            ${lignesHtml}
            <tr class="total-row">
              <td colspan="8">Total</td>
              <td class="amount-cell">${echapperHtml(formaterMontantDh(montantTotal))}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <footer class="footer">
        <p class="note">
          Les séances gratuites sont affichées avec un prix de 0 dh. Les séances payantes
          sont calculées selon la durée réelle et le tarif horaire appliqué à chaque séance.
        </p>
      </footer>
    </main>
  </body>
</html>`;
}

function resoudrePlageDatesMonetisation(filtreDu, filtreAu) {
  const dateAujourdhui = convertirInstantEnDateHeureZonnee(
    new Date(),
    CENTRAL_CALENDAR_TIMEZONE
  ).date;
  const au = filtreDu?.valeur && !filtreAu?.valeur ? dateAujourdhui : filtreAu?.valeur || null;
  const du = filtreDu?.valeur || null;

  if (au && au > dateAujourdhui) {
    throw creerErreurHttp(400, "La date de fin ne peut pas être future.");
  }

  if (du && au && du > au) {
    throw creerErreurHttp(400, "La date de début doit être antérieure ou égale à la date de fin.");
  }

  return { du, au };
}

function filtrerSeancesParIntervenants(seances, intervenantIds = []) {
  const ids = new Set(intervenantIds.map(normaliserIdentifiantIntervenant).filter(Boolean));
  return ids.size === 0
    ? seances
    : seances.filter((seance) => ids.has(normaliserIdentifiantIntervenant(seance?.intervenant_id)));
}

function filtrerCatalogueParIntervenants(catalogue, intervenantIds = []) {
  const ids = new Set(intervenantIds.map(normaliserIdentifiantIntervenant).filter(Boolean));
  if (ids.size === 0) {
    return catalogue;
  }

  const intervenants = (catalogue?.intervenants || []).filter((intervenant) =>
    ids.has(normaliserIdentifiantIntervenant(intervenant?.intervenant_id))
  );
  return {
    ...catalogue,
    intervenants,
    comptes: intervenants.map((intervenant) => ({
      valeur: intervenant.nom,
      cle: intervenant.cle,
      intervenant_id: intervenant.intervenant_id,
      tarif_horaire: intervenant.tarif_horaire,
    })),
  };
}

function construireLignesMonetisation(seances, comptesCatalogueParNom, comptesVisiblesParCle) {
  return seances
    .filter(estSeanceFaiteMonetisation)
    .sort(trierSeancesParDateEtHeure)
    .map((seance) => {
      const cle = cleIntervenantMonetisation(seance);
      const compteVisible = comptesVisiblesParCle.get(cle);
      const tarifUnitaire = compteVisible
        ? obtenirTarifUnitaireCompte(compteVisible, comptesCatalogueParNom)
        : 0;
      const estGratuite = estSeanceGratuiteMonetisation(seance);
      const dureeMinutes = calculerDureeMinutes(seance);
      const tarifHoraire = obtenirTarifEffectifSeance(seance, tarifUnitaire);

      return {
        id: seance.id,
        handler_id: normaliserIdentifiantIntervenant(seance?.handler_id),
        handler_public_id: seance?.handler_public_id || null,
        handler_nom: seance?.handler_nom || null,
        intervenant_id: normaliserIdentifiantIntervenant(seance?.intervenant_id),
        // The display name is deliberately not an identifier: multiple
        // realisateurs may share it. Keep the stable internal key alongside
        // the human label so totals and PDF rows never merge by name.
        cle_intervenant: cle,
        intervenant: compteVisible?.nom || libelleIntervenantMonetisation(seance),
        // Alias interne conservé pour les gabarits de relevé historiques.
        compte: compteVisible?.nom || libelleIntervenantMonetisation(seance),
        date: seance.date,
        heure_debut: seance.heure_debut,
        heure_fin: seance.heure_fin,
        etudiant: seance.etudiant || "",
        matiere: seance.matiere || "",
        duree_minutes: dureeMinutes,
        duree_label: dureeMinutes > 0 ? `${dureeMinutes} min` : "-",
        est_gratuite: estGratuite,
        // Exposé ligne par ligne afin qu'un relevé garde la trace du tarif
        // effectivement appliqué, même après une modification de la grille.
        tarif_horaire: tarifHoraire,
        montant: estGratuite ? 0 : calculerMontantSeance(seance, tarifUnitaire),
      };
    });
}

async function recupererMonetisation(req, res) {
  try {
    const filtreMois = lireFiltreMoisMonetisation(req.query?.mois);
    const modePeriode = lireModePeriodeMonetisation(req.query?.mode);
    const filtreAnnee = lireFiltreAnneeMonetisation(req.query?.annee);
    const filtreDu = lireDateIso(req.query?.du);
    const filtreAu = lireDateIso(req.query?.au);

    if (filtreMois.invalide) {
      return res.status(400).json({
        message: "Le mois de monétisation doit être au format YYYY-MM.",
      });
    }

    if (modePeriode.invalide) {
      return res.status(400).json({
        message: "Le mode de monétisation doit être 'annual', 'global' ou 'custom'.",
      });
    }

    if (filtreAnnee.invalide) {
      return res.status(400).json({
        message: "L'année de monétisation doit être au format YYYY.",
      });
    }

    if (filtreDu.invalide || filtreAu.invalide) {
      return res.status(400).json({
        message: "Les dates de début et de fin doivent être au format YYYY-MM-DD.",
      });
    }

    const plageDates = resoudrePlageDatesMonetisation(filtreDu, filtreAu);
    if (modePeriode.valeur === "custom" && !plageDates.du && !plageDates.au) {
      return res.status(400).json({
        message: "Une période personnalisée nécessite une date de début ou de fin.",
      });
    }
    const scopeMonetisation = await resoudreScopeMonetisation(req);
    const [seancesBrutes, intervenantsAutorises] = await Promise.all([
      scopeMonetisation.globaleSuperAdmin
        ? listerToutesLesSeancesPourMonetisation()
        : listerSeancesPourMonetisationScopees(scopeMonetisation),
      listerIntervenantsAutorisesMonetisation(req),
    ]);
    const seancesScopees = normaliserSeancesPourMonetisationIntervenant(seancesBrutes);
    const catalogueComplet = construireCatalogueIntervenantsMonetisation(
      seancesScopees,
      intervenantsAutorises
    );
    const catalogue = filtrerCatalogueParIntervenants(
      catalogueComplet,
      scopeMonetisation.intervenantIds
    );
    const seances = filtrerSeancesParIntervenants(
      seancesScopees,
      scopeMonetisation.intervenantIds
    );
    const contexte = construireContexteMonetisation(seances, catalogue);
    const { comptesCatalogueParNom, comptesVisibles } = contexte;
    const seancesVisibles = filtrerSeancesParPlageDates(
      contexte.seancesVisibles,
      plageDates.du,
      plageDates.au
    );
    const moisDisponibles = listerMoisDisponibles(seancesVisibles);
    const anneesDisponiblesInitiales = listerAnneesDisponibles(seancesVisibles);
    const periodePersonnalisee = Boolean(filtreDu.valeur || filtreAu.valeur);
    const modeSelectionne = periodePersonnalisee
      ? "custom"
      : filtreMois.valeur
        ? "monthly"
        : modePeriode.valeur;
    const anneeSelectionnee =
      modeSelectionne === "annual"
        ? filtreAnnee.valeur || anneesDisponiblesInitiales[0] || String(new Date().getFullYear())
        : filtreMois.valeur
          ? filtreMois.valeur.slice(0, 4)
          : null;
    const anneesDisponibles = Array.from(
      new Set(
        [anneeSelectionnee, ...anneesDisponiblesInitiales].filter(
          (annee) => REGEX_ANNEE_ISO.test(String(annee || ""))
        )
      )
    ).sort((premiereAnnee, secondeAnnee) => secondeAnnee.localeCompare(premiereAnnee));
    const seancesFiltrees = periodePersonnalisee
      ? seancesVisibles
      : filtreMois.valeur
      ? filtrerSeancesParMois(seancesVisibles, filtreMois.valeur)
      : modeSelectionne === "global"
        ? seancesVisibles
        : filtrerSeancesParAnnee(seancesVisibles, anneeSelectionnee);
    const moisReleveDisponibles = filtreMois.valeur
      ? moisDisponibles
      : modeSelectionne === "global"
        ? moisDisponibles
        : listerMoisDisponibles(seancesFiltrees);
    const nombreSeancesFacturables = seancesFiltrees.filter(estSeanceFacturableMonetisation).length;
    const nombreSeancesEssaiFaites = seancesFiltrees.filter(
      (seance) => estSeanceFaiteMonetisation(seance) && estSeanceGratuiteMonetisation(seance)
    ).length;
    const statsComptes = {};
    const statsComptesParCle = {};
    const ordreComptes = [];
    let montantTotal = 0;
    let nombreTotalFacturable = 0;

    const comptesVisiblesParCle = new Map(
      comptesVisibles.map((compteVisible) => [compteVisible.cle, compteVisible])
    );
    const intervenants = comptesVisibles.map((compteVisible) => {
      const tarifUnitaire = obtenirTarifUnitaireCompte(compteVisible, comptesCatalogueParNom);
      const stats = calculerMonetisationPourIntervenant(
        seancesFiltrees,
        compteVisible.cle,
        tarifUnitaire
      );

      // `comptes` and `ordre_comptes` are legacy DTO fields. Retain the
      // first readable-name entry for older clients, while the unambiguous
      // key map below is the source of truth for current consumers.
      ordreComptes.push(compteVisible.nom);
      if (!statsComptes[compteVisible.nom]) {
        statsComptes[compteVisible.nom] = stats;
      }
      statsComptesParCle[compteVisible.cle] = stats;
      montantTotal += stats.montant_du;
      nombreTotalFacturable += stats.seances_facturables;
      return {
        intervenant_id: compteVisible.intervenant_id,
        nom: compteVisible.nom,
        peut_exporter_releve: req.modeMonetisationGlobaleSuperAdmin !== true &&
          req.scope?.estHandler === true &&
          seancesFiltrees.some((seance) => Number(seance.handler_id) === Number(req.scope.utilisateurId) &&
            Number(seance.intervenant_id) === Number(compteVisible.intervenant_id) &&
            estSeanceRealiseePourReleve(seance)),
        ...stats,
      };
    });
    const equipesParId = new Map();
    seancesFiltrees.filter(estSeanceFaiteMonetisation).sort(trierSeancesParDateEtHeure).forEach((seance) => {
      const compteVisible = comptesVisiblesParCle.get(cleIntervenantMonetisation(seance));
      const tarifUnitaire = compteVisible
        ? obtenirTarifUnitaireCompte(compteVisible, comptesCatalogueParNom)
        : 0;
      const id = Number(seance.handler_id || 0);
      const equipe = equipesParId.get(id) || {
        handler_id: id || null,
        handler_public_id: seance.handler_public_id || null,
        handler_nom: seance.handler_nom || null,
        nombre_seances: 0,
        seances_facturables: 0,
        seances_essai_faites: 0,
        montant_total: 0,
      };
      equipe.nombre_seances += 1;
      if (estSeanceGratuiteMonetisation(seance)) {
        equipe.seances_essai_faites += 1;
      } else {
        equipe.seances_facturables += 1;
      }
      const montant = estSeanceGratuiteMonetisation(seance) ? 0 : calculerMontantSeance(seance, tarifUnitaire);
      equipe.montant_total = Number((equipe.montant_total + montant).toFixed(2));
      equipesParId.set(id, equipe);
    });
    // Le sélecteur de l'interface ne doit proposer que des comptes réels.
    // Les anciennes séances sans `intervenant_id` restent présentes dans les
    // relevés et les totaux historiques, mais ne constituent pas un
    // Réalisateur sélectionnable.
    const intervenantsDisponibles = catalogueComplet.intervenants.filter((intervenant) =>
      Boolean(normaliserIdentifiantIntervenant(intervenant?.intervenant_id))
    );

    const reponse = {
      monetisation: {
        montant_total: montantTotal,
        nombre_total_facturable: nombreTotalFacturable,
        intervenants_disponibles: intervenantsDisponibles.map((intervenant) => ({
          intervenant_id: intervenant.intervenant_id,
          nom: intervenant.nom,
        })),
        intervenants,
        equipes: Array.from(equipesParId.values()).sort((a, b) =>
          String(a.handler_nom || a.handler_public_id || "")
            .localeCompare(String(b.handler_nom || b.handler_public_id || ""), "fr")
        ),
        ordre_comptes: ordreComptes,
        comptes: statsComptes,
        comptes_par_cle: statsComptesParCle,
        periode: {
          mode_selectionne: modeSelectionne,
          annee_selectionnee: anneeSelectionnee,
          annees_disponibles: anneesDisponibles,
          mois_selectionne: filtreMois.valeur,
          mois_disponibles: moisDisponibles,
          mois_releve_disponibles: moisReleveDisponibles,
          nombre_seances: seancesFiltrees.length,
          nombre_seances_facturables: nombreSeancesFacturables,
          nombre_seances_essai_faites: nombreSeancesEssaiFaites,
          du: plageDates.du,
          au: plageDates.au,
          intervenant_id:
            scopeMonetisation.intervenantIds.length === 1
              ? scopeMonetisation.intervenantIds[0]
              : null,
          intervenant_ids: scopeMonetisation.intervenantIds,
        },
      },
    };

    if (scopeMonetisation.globaleSuperAdmin) {
      reponse.portee = {
        type: "super_admin_globale",
        intervenant_id:
          scopeMonetisation.intervenantIds.length === 1
            ? scopeMonetisation.intervenantIds[0]
            : null,
      };
    }

    return res.json(reponse);
  } catch (error) {
    const status = Number(error.status || 500);
    if (status < 500) {
      return res.status(status).json({ message: error.message });
    }
    console.error("Erreur monétisation:", error);
    return res.status(500).json({ message: "Erreur lors du calcul de la monétisation." });
  }
}

// Creating the email copy is a side effect and therefore uses a CSRF-protected
// POST. The legacy GET report remains a read-only export for existing clients.
async function telechargerReleveRemuneration(req, res) {
  let cleEnCours = null;
  let handlerReferenceEnCours = null;
  try {
    const handlerId = normaliserIdentifiantIntervenant(req.scope?.utilisateurId);
    if (!handlerId || req.scope?.estHandler !== true ||
      !req.scope?.handlerOwnIds?.some((id) => Number(id) === handlerId)) {
      return res.status(403).json({ code: "HANDLER_REQUIRED", message: "Seul le Handler de l'équipe peut établir ce relevé." });
    }

    const body = req.body || {};
    const envoyerEmail = body.envoyer_email === undefined ? true : body.envoyer_email;
    if (typeof envoyerEmail !== "boolean") {
      return res.status(400).json({ message: "Choisissez si vous souhaitez recevoir une copie par e-mail." });
    }
    const filtreIntervenants = lireListeIntervenantsMonetisation(body.intervenant_ids ?? body.intervenant_id);
    if (filtreIntervenants.invalide || filtreIntervenants.valeur.length !== 1) {
      return res.status(400).json({ message: "Choisissez un seul réalisateur pour le relevé." });
    }
    if (body.handler_id !== undefined && Number(body.handler_id) !== handlerId) {
      return res.status(404).json({ message: "Équipe introuvable." });
    }
    if (body.format !== undefined && body.format !== "pdf") {
      return res.status(400).json({ message: "Ce relevé est disponible au format PDF." });
    }
    const professeurId = filtreIntervenants.valeur[0];
    const mode = String(body.mode || "custom").trim();
    const filtreDu = lireDateIso(body.du);
    const filtreAu = lireDateIso(body.au);
    if (!["global", "custom"].includes(mode) || filtreDu.invalide || filtreAu.invalide ||
      (mode === "custom" && (!filtreDu.valeur || !filtreAu.valeur)) ||
      (mode === "global" && (filtreDu.valeur || filtreAu.valeur))) {
      return res.status(400).json({ message: "Choisissez une période valide avec une date de début et une date de fin, ou toutes les périodes." });
    }
    const plageDates = resoudrePlageDatesMonetisation(filtreDu, filtreAu);
    cleEnCours = [handlerId, professeurId, mode, plageDates.du, plageDates.au].join(":");
    if (relevesRemunerationEnCours.has(cleEnCours)) {
      cleEnCours = null;
      return res.status(429).json({ message: "Ce relevé est déjà en cours de préparation." });
    }
    relevesRemunerationEnCours.add(cleEnCours);
    if (envoyerEmail) {
      if (referencesRelevesEnCours.has(handlerId)) {
        relevesRemunerationEnCours.delete(cleEnCours);
        cleEnCours = null;
        return res.status(429).json({ message: "Un autre relevé est déjà en cours d'envoi." });
      }
      referencesRelevesEnCours.add(handlerId);
      handlerReferenceEnCours = handlerId;
    }

    // A dual-role Handler may read their own lessons in other teams in the
    // dashboard. A remuneration statement may only include the team they own.
    const [handler, professeur, seances] = await Promise.all([
      trouverUtilisateurParId(handlerId),
      trouverUtilisateurParId(professeurId),
      listerSeancesPourMonetisationScopees({ handlerIds: [handlerId], intervenantId: professeurId }),
    ]);
    const maintenant = Date.now();
    const seancesEquipe = seances.filter((seance) => !seance.deleted_at &&
      Number(seance.handler_id) === handlerId &&
      Number(seance.intervenant_id) === professeurId);
    if (!seancesEquipe.length) {
      return res.status(404).json({ message: "Aucune séance de ce réalisateur dans votre équipe." });
    }
    const seancesRealisees = filtrerSeancesParPlageDates(seancesEquipe, plageDates.du, plageDates.au)
      .filter((seance) => estSeanceRealiseePourReleve(seance, maintenant))
      .sort(trierSeancesParDateEtHeure);
    if (!seancesRealisees.length) {
      return res.status(422).json({ message: "Aucune séance réalisée pour ce réalisateur sur cette période." });
    }
    if (envoyerEmail && !handler?.email) {
      return res.status(503).json({ code: "RELEVE_EMAIL_FAILED", message: "Votre compte ne possède pas d'adresse e-mail pour recevoir la copie du relevé." });
    }

    const lignes = seancesRealisees.map((seance) => {
      const essai = estSeanceGratuiteMonetisation(seance);
      const tarif = obtenirTarifEffectifSeance(seance, seance.intervenant_tarif_horaire);
      return {
        date: seance.date, heure_debut: seance.heure_debut, heure_fin: seance.heure_fin,
        etudiant: seance.etudiant || "", parent: seance.parent || "", matiere: seance.matiere || "",
        duree_minutes: calculerDureeMinutes(seance), est_gratuite: essai,
        tarif_horaire: essai ? 0 : tarif,
        montant: essai ? 0 : Math.round((calculerMontantSeance(seance, tarif) + Number.EPSILON) * 100) / 100,
      };
    });
    const totaux = lignes.reduce((total, ligne) => {
      total.nombre_seances += 1;
      total.duree_minutes += ligne.duree_minutes;
      if (ligne.est_gratuite) {
        total.nombre_essais += 1;
        total.duree_essai_minutes += ligne.duree_minutes;
      } else {
        total.nombre_payantes += 1;
        total.duree_payante_minutes += ligne.duree_minutes;
        total.montantCentimes += Math.round(ligne.montant * 100);
      }
      return total;
    }, { nombre_seances: 0, nombre_payantes: 0, nombre_essais: 0, duree_minutes: 0,
      duree_payante_minutes: 0, duree_essai_minutes: 0, montantCentimes: 0 });
    totaux.montant_total = totaux.montantCentimes / 100;
    delete totaux.montantCentimes;
    const handlerPublicId = handler.public_id || seancesEquipe[0].handler_public_id || `Compte ${handlerId}`;
    const professeurPublicId = professeur?.public_id || seancesEquipe[0].intervenant_public_id || `Compte ${professeurId}`;
    const referenceReleve = await lireProchaineReferenceReleve(handlerId, handlerPublicId);
    const du = mode === "global" ? lignes[0].date : plageDates.du;
    const au = mode === "global" ? lignes[lignes.length - 1].date : plageDates.au;
    const periodeLabel = `${mode === "global" ? "Toutes les périodes · " : ""}Du ${formaterDateReleve(du)} au ${formaterDateReleve(au)} inclus`;
    const dateGenerationLabel = new Intl.DateTimeFormat("fr-FR", {
      timeZone: CENTRAL_CALENDAR_TIMEZONE, day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    }).format(new Date(maintenant));
    const html = construireHtmlReleveRemuneration({ handlerPublicId, professeurPublicId, referenceReleve,
      periodeLabel, dateGenerationLabel, lignes, totaux });
    const pdf = await genererPdfDepuisHtml(html, { pagination: true });
    const nomFichier = `releve-remuneration-${normaliserNomFichier(handlerPublicId)}-${normaliserNomFichier(professeurPublicId)}-${du}-${au}.pdf`;
    // No document, payment record, delivery ledger or attachment file is stored.
    // When opted in, send the exact same in-memory PDF as the browser download.
    if (envoyerEmail) {
      const livraison = await envoyerCopieReleveRemuneration({ email: handler.email, handlerPublicId,
        professeurPublicId, referenceReleve, periodeLabel, dateGenerationLabel, nombreSeances: totaux.nombre_seances,
        montantTotal: totaux.montant_total, nomFichier, pdf });
      if (!livraison.envoye) {
        return res.status(503).json({ code: "RELEVE_EMAIL_FAILED",
          message: "La copie du relevé n'a pas pu être envoyée à votre adresse e-mail. Réessayez dans quelques instants." });
      }
      // The sequence advances only after SMTP confirms acceptance of the copy.
      await consommerReferenceReleve(handlerId);
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${nomFichier}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Releve-Email", envoyerEmail ? "sent" : "skipped");
    res.setHeader("X-Releve-Reference", referenceReleve);
    return res.send(pdf);
  } catch (error) {
    const status = Number(error.status || 500);
    console.error("Erreur relevé de rémunération:", error.message);
    return res.status(status).json({ message: status >= 500
      ? "Le relevé n'a pas pu être préparé. Réessayez dans quelques instants." : error.message });
  } finally {
    if (cleEnCours) relevesRemunerationEnCours.delete(cleEnCours);
    if (handlerReferenceEnCours !== null) referencesRelevesEnCours.delete(handlerReferenceEnCours);
  }
}

async function telechargerReleveMonetisation(req, res) {
  try {
    const filtreMois = lireFiltreMoisMonetisation(req.query?.mois);
    const modePeriode = lireModePeriodeMonetisation(req.query?.mode);
    const filtreAnnee = lireFiltreAnneeMonetisation(req.query?.annee);
    const filtreDu = lireDateIso(req.query?.du);
    const filtreAu = lireDateIso(req.query?.au);
    const formatReleve = lireFormatReleveMonetisation(req.query?.format);

    if (filtreMois.invalide) {
      return res.status(400).json({
        message: "Le mois du relevé doit être au format YYYY-MM.",
      });
    }

    if (!filtreMois.valeur && modePeriode.invalide) {
      return res.status(400).json({
        message: "Le mode du relevé doit être 'annual', 'global' ou 'custom'.",
      });
    }

    if (!filtreMois.valeur && filtreAnnee.invalide) {
      return res.status(400).json({
        message: "L'année du relevé doit être au format YYYY.",
      });
    }

    if (formatReleve.invalide) {
      return res.status(400).json({
        message: "Le format du relevé doit être 'pdf' ou 'html'.",
      });
    }

    if (filtreDu.invalide || filtreAu.invalide) {
      return res.status(400).json({
        message: "Les dates de début et de fin doivent être au format YYYY-MM-DD.",
      });
    }

    const plageDates = resoudrePlageDatesMonetisation(filtreDu, filtreAu);
    if (modePeriode.valeur === "custom" && !plageDates.du && !plageDates.au) {
      return res.status(400).json({
        message: "Une période personnalisée nécessite une date de début ou de fin.",
      });
    }

    const periodeSelectionnee = construirePeriodeReleveMonetisation({
      filtreMois,
      modePeriode,
      filtreAnnee,
      filtreDu: { valeur: plageDates.du },
      filtreAu: { valeur: plageDates.au },
    });

    const comptesDemandes = lireListeComptesMonetisation(req.query?.compte);
    const scopeMonetisation = await resoudreScopeMonetisation(req);
    const [seancesBrutes, intervenantsAutorises] = await Promise.all([
      scopeMonetisation.globaleSuperAdmin
        ? listerToutesLesSeancesPourMonetisation()
        : listerSeancesPourMonetisationScopees(scopeMonetisation),
      listerIntervenantsAutorisesMonetisation(req),
    ]);
    const seances = normaliserSeancesPourMonetisationIntervenant(seancesBrutes);
    const catalogue = construireCatalogueIntervenantsMonetisation(seances, intervenantsAutorises);
    const { comptesCatalogueParNom, seancesVisibles, comptesVisibles } =
      construireContexteMonetisation(seances, catalogue);
    const comptesVisiblesParCle = new Map(
      comptesVisibles.map((compteVisible) => [compteVisible.cle, compteVisible])
    );
    const comptesVisiblesParId = new Map(
      comptesVisibles
        .filter((compteVisible) => normaliserIdentifiantIntervenant(compteVisible.intervenant_id))
        .map((compteVisible) => [Number(compteVisible.intervenant_id), compteVisible])
    );
    const comptesVisiblesParNom = new Map();
    comptesVisibles.forEach((compteVisible) => {
      const cleNom = normaliserCleCompte(compteVisible.nom);
      const comptesHomonymes = comptesVisiblesParNom.get(cleNom) || [];
      comptesHomonymes.push(compteVisible);
      comptesVisiblesParNom.set(cleNom, comptesHomonymes);
    });
    const comptesSelectionnes = Array.from(
      new Map(
        (scopeMonetisation.intervenantIds.length > 0
          ? scopeMonetisation.intervenantIds.map((intervenantId) =>
              comptesVisiblesParId.get(Number(intervenantId))
            )
          : comptesDemandes.flatMap(
              (nomCompte) => comptesVisiblesParNom.get(normaliserCleCompte(nomCompte)) || []
            )
        )
          .filter(Boolean)
          .map((compteVisible) => [compteVisible.cle, compteVisible])
      ).values()
    );

    if (comptesSelectionnes.length === 0) {
      return res.status(400).json({
        message: "Sélectionnez au moins un réalisateur disponible pour télécharger le relevé.",
      });
    }

    const comptesSelectionnesParCle = new Map(
      comptesSelectionnes.map((compteVisible) => [compteVisible.cle, compteVisible])
    );
    const lignes = construireLignesMonetisation(
      filtrerSeancesPourPeriodeReleveMonetisation(seancesVisibles, periodeSelectionnee).filter(
        (seance) => comptesSelectionnesParCle.has(cleIntervenantMonetisation(seance))
      ),
      comptesCatalogueParNom,
      comptesVisiblesParCle
    );
    const totauxParCompte = {};

    comptesSelectionnes.forEach((compteVisible) => {
      totauxParCompte[compteVisible.cle] = {
        seances_facturables: 0,
        seances_gratuites: 0,
        montant_total: 0,
      };
    });

    lignes.forEach((ligne) => {
      const totalCompte = totauxParCompte[ligne.cle_intervenant];

      if (!totalCompte) {
        return;
      }

      if (ligne.est_gratuite) {
        totalCompte.seances_gratuites += 1;
      } else {
        totalCompte.seances_facturables += 1;
        totalCompte.montant_total += ligne.montant;
      }
    });

    const montantTotal = lignes.reduce((total, ligne) => total + ligne.montant, 0);
    const dateGeneration = new Date();
    const html = construireHtmlReleveMonetisation({
      periode: periodeSelectionnee,
      comptesSelectionnes,
      lignes,
      totauxParCompte,
      montantTotal,
      dateGeneration,
    });
    const suffixeComptes = comptesSelectionnes
      .map((compteVisible) => normaliserNomFichier(compteVisible.nom))
      .filter(Boolean)
      .join("-");

    if (formatReleve.valeur === "html") {
      const nomFichierHtml = construireNomFichierReleveMonetisation(
        periodeSelectionnee,
        suffixeComptes,
        "html"
      );
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${nomFichierHtml}"`);
      return res.send(html);
    }

    const pdf = await genererPdfDepuisHtml(html);
    const nomFichierPdf = construireNomFichierReleveMonetisation(
      periodeSelectionnee,
      suffixeComptes,
      "pdf"
    );

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${nomFichierPdf}"`);
    return res.send(pdf);
  } catch (error) {
    console.error("Erreur relevé monétisation:", error);
    const status = Number(error.status || 500);
    return res.status(status).json({
      message: status >= 500 ? "Erreur lors de la génération du relevé." : error.message,
    });
  }
}

async function recupererMonetisationGlobaleAdministration(req, res) {
  req.modeMonetisationGlobaleSuperAdmin = true;
  return recupererMonetisation(req, res);
}

async function telechargerReleveMonetisationGlobaleAdministration(req, res) {
  req.modeMonetisationGlobaleSuperAdmin = true;
  return telechargerReleveMonetisation(req, res);
}

module.exports = {
  recupererMonetisation,
  telechargerReleveRemuneration,
  telechargerReleveMonetisation,
  recupererMonetisationGlobaleAdministration,
  telechargerReleveMonetisationGlobaleAdministration,
};
