import { requeteAvecOffline } from "./offline.js";

let csrfToken = null;

function mettreAJourTokenDepuisReponse(reponse) {
  const tokenRecu = reponse.headers.get("x-csrf-token");

  if (tokenRecu) {
    csrfToken = tokenRecu;
  }
}

export function viderTokenCsrf() {
  csrfToken = null;
}

// File exports that send an email are explicit online actions. They must not
// enter the offline queue or be retried automatically after a lost response.
export async function envoyerRequeteFichier(url, options = {}) {
  const methode = String(options.method || "GET").toUpperCase();
  const headers = {
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    ...(options.headers || {}),
  };
  if (!["GET", "HEAD", "OPTIONS"].includes(methode) && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const reponse = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    method: methode,
    headers,
    body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body,
  });
  mettreAJourTokenDepuisReponse(reponse);
  if (!reponse.ok) {
    const donnees = await reponse.json().catch(() => ({}));
    const erreur = new Error(donnees.message || "Impossible de télécharger le relevé.");
    erreur.status = reponse.status;
    erreur.code = donnees.code || null;
    throw erreur;
  }
  return reponse;
}

export async function envoyerRequete(url, options = {}) {
  return requeteAvecOffline(url, options, async () => {
  const methode = String(options.method || "GET").toUpperCase();
  const corps =
    options.body instanceof FormData ||
    typeof options.body === "string" ||
    options.body === undefined ||
    options.body === null
      ? options.body
      : JSON.stringify(options.body);
  const headers = {
    ...(options.body instanceof FormData
      ? {}
      : { "Content-Type": "application/json" }),
    "X-Requested-With": "XMLHttpRequest",
    ...(options.headers || {}),
  };

  if (!["GET", "HEAD", "OPTIONS"].includes(methode) && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }

  const reponse = await fetch(url, {
    credentials: "same-origin",
    ...options,
    method: methode,
    headers,
    body: corps,
  });

  mettreAJourTokenDepuisReponse(reponse);

  const donnees = await reponse.json().catch(() => ({}));

  if (!reponse.ok) {
    const erreur = new Error(donnees.message || "Une erreur est survenue.");
    erreur.status = reponse.status;
    erreur.code = donnees.code || null;
    erreur.details = donnees.details || null;
    erreur.avertissement = donnees.avertissement || null;
    erreur.retryAfter = reponse.headers.get("Retry-After");
    throw erreur;
  }

  return donnees;
  });
}
