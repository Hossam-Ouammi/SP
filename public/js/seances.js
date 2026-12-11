import { envoyerRequete, envoyerRequeteFichier } from "./http.js";

export async function recupererSeances() {
  const resultat = await envoyerRequete("/api/seances");
  return resultat.seances;
}

export async function recupererOptionsSeances() {
  const resultat = await envoyerRequete("/api/seances/options");
  return resultat.options;
}

export async function ajouterSeance(donneesSeance) {
  const resultat = await envoyerRequete("/api/seances", {
    method: "POST",
    body: JSON.stringify(donneesSeance),
  });

  return resultat.seance;
}

export async function modifierSeance(seanceId, donneesSeance) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}`, {
    method: "PUT",
    body: JSON.stringify(donneesSeance),
  });

  return resultat.seance;
}

export async function modifierTarifSeance(seanceId, tarif) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}/tarif`, {
    method: "PATCH",
    body: JSON.stringify({ tarif_horaire_personnalise: tarif }),
  });
  return resultat.seance;
}

export async function dupliquerSeance(seanceId, destination) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}/dupliquer`, {
    method: "POST", body: JSON.stringify(destination),
  });
  return resultat.seance;
}

export async function repeterSeance(seanceId, nombreSemaines) {
  return envoyerRequete(`/api/seances/${seanceId}/repeter`, {
    method: "POST", body: JSON.stringify({ nombre_semaines: nombreSemaines }),
  });
}

export async function supprimerSeance(seanceId) {
  return envoyerRequete(`/api/seances/${seanceId}`, {
    method: "DELETE",
  });
}

export async function changerStatutSeance(seanceId, statutSeance) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}/statut`, {
    method: "PATCH",
    body: JSON.stringify({
      statut_seance: statutSeance,
    }),
  });

  return resultat.seance;
}

export async function recupererIndisponibilites() {
  const resultat = await envoyerRequete("/api/indisponibilites");
  return resultat.indisponibilites;
}

export async function deplacerSeance(seanceId, date, heureDebut) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}/horaire`, {
    method: "PATCH",
    body: JSON.stringify({ date, heure_debut: heureDebut }),
  });
  return resultat.seance;
}

export async function redimensionnerSeance(seanceId, heureDebut, dureeMinutes) {
  const resultat = await envoyerRequete(`/api/seances/${seanceId}/duree`, {
    method: "PATCH",
    body: JSON.stringify({ heure_debut: heureDebut, duree_minutes: dureeMinutes }),
  });
  return resultat.seance;
}

// The Handler calendar deliberately uses a separate read-only projection.
// `/api/indisponibilites` stays reserved for Professors' personal module.
export async function recupererIndisponibilitesCalendrierCentral() {
  const resultat = await envoyerRequete("/api/dashboard/indisponibilites");
  return resultat.indisponibilites;
}

export async function creerIndisponibilite(donneesIndisponibilite) {
  return envoyerRequete("/api/indisponibilites", {
    method: "POST",
    body: JSON.stringify(donneesIndisponibilite),
  });
}

export async function modifierIndisponibilite(indisponibiliteId, donneesIndisponibilite) {
  return envoyerRequete(`/api/indisponibilites/${indisponibiliteId}`, {
    method: "PUT",
    body: JSON.stringify(donneesIndisponibilite),
  });
}

export function dupliquerSemaineIndisponibilites(semaine) {
  return envoyerRequete("/api/indisponibilites/dupliquer-semaine", {
    method: "POST", body: JSON.stringify({ semaine }),
  });
}

export function redimensionnerIndisponibilite(id, heure_debut, heure_fin) {
  return envoyerRequete(`/api/indisponibilites/${id}/plage`, {
    method: "PATCH", body: JSON.stringify({ heure_debut, heure_fin }),
  });
}

export async function supprimerIndisponibilite(indisponibiliteId) {
  return envoyerRequete(`/api/indisponibilites/${indisponibiliteId}`, {
    method: "DELETE",
  });
}

export async function recupererHistoriqueActions() {
  const resultat = await envoyerRequete("/api/historique");
  return resultat.historique;
}

export async function recupererDetailHistorique(entreeId) {
  const resultat = await envoyerRequete(`/api/historique/${entreeId}`);
  return resultat.entree;
}

export async function supprimerEntreeHistorique(entreeId, motDePasseActuel) {
  return envoyerRequete(`/api/historique/${Number(entreeId)}`, {
    method: "DELETE",
    body: JSON.stringify({
      mot_de_passe_actuel: motDePasseActuel,
    }),
  });
}

export async function recupererMonetisation(options = {}) {
  const parametres = new URLSearchParams();

  if (typeof options === "string") {
    if (options && options !== "all") {
      parametres.set("mois", options);
    }
  } else {
    const mode = String(options?.mode || "").trim();
    const annee = String(options?.annee || "").trim();
    const mois = String(options?.mois || "").trim();
    const du = String(options?.du || "").trim();
    const au = String(options?.au || "").trim();
    const intervenants = Array.isArray(options?.intervenant_ids)
      ? options.intervenant_ids
      : options?.intervenant_id === undefined || options?.intervenant_id === null
        ? []
        : [options.intervenant_id];

    if (mois && mois !== "all") {
      parametres.set("mois", mois);
    } else {
      if (mode) {
        parametres.set("mode", mode);
      }

      if (annee) {
        parametres.set("annee", annee);
      }
    }

    if (du) {
      parametres.set("du", du);
    }

    if (au) {
      parametres.set("au", au);
    }

    intervenants.forEach((intervenantId) => {
      if (String(intervenantId || "").trim()) {
        parametres.append("intervenant_id", String(intervenantId));
      }
    });
  }

  const suffixe = parametres.toString() ? `?${parametres.toString()}` : "";
  const resultat = await envoyerRequete(`/api/monetisation${suffixe}`);
  return resultat.monetisation;
}

export async function telechargerReleveMonetisation(options = {}, comptes = []) {
  const parametres = new URLSearchParams();
  let format = "pdf";

  if (typeof options === "string") {
    if (options && options !== "all") {
      parametres.set("mois", options);
    }
  } else {
    format = String(options?.format || "pdf").trim().toLowerCase() || "pdf";
    const mode = String(options?.mode || "").trim();
    const annee = String(options?.annee || "").trim();
    const mois = String(options?.mois || "").trim();
    const du = String(options?.du || "").trim();
    const au = String(options?.au || "").trim();
    const intervenants = Array.isArray(options?.intervenant_ids)
      ? options.intervenant_ids
      : options?.intervenant_id === undefined || options?.intervenant_id === null
        ? []
        : [options.intervenant_id];

    if (mois && mois !== "all") {
      parametres.set("mois", mois);
    } else {
      if (mode) {
        parametres.set("mode", mode);
      }

      if (annee) {
        parametres.set("annee", annee);
      }
    }

    if (du) {
      parametres.set("du", du);
    }

    if (au) {
      parametres.set("au", au);
    }

    intervenants.forEach((intervenantId) => {
      if (String(intervenantId || "").trim()) {
        parametres.append("intervenant_id", String(intervenantId));
      }
    });
  }

  parametres.set("format", format === "html" ? "html" : "pdf");

  comptes.forEach((compte) => {
    if (compte) {
      parametres.append("compte", compte);
    }
  });

  const reponse = await fetch(`/api/monetisation/releve?${parametres.toString()}`, {
    credentials: "same-origin",
    headers: {
      "X-Requested-With": "XMLHttpRequest",
    },
  });

  if (!reponse.ok) {
    const texteErreur = await reponse.text().catch(() => "");
    let donneesErreur = {};

    if (texteErreur) {
      try {
        donneesErreur = JSON.parse(texteErreur);
      } catch (error) {
        donneesErreur = {
          message: texteErreur,
        };
      }
    }

    const erreur = new Error(donneesErreur.message || "Une erreur est survenue.");
    erreur.status = reponse.status;
    throw erreur;
  }

  const blob = await reponse.blob();
  const disposition = reponse.headers.get("content-disposition") || "";
  const correspondanceNomFichier = disposition.match(/filename="?([^";]+)"?/i);

  return {
    blob,
    fileName: correspondanceNomFichier?.[1] || "releve-monetisation.pdf",
  };
}

export async function telechargerReleveRemuneration(options) {
  const reponse = await envoyerRequeteFichier("/api/monetisation/releve", {
    method: "POST",
    body: options,
  });
  const emailEnvoye = options?.envoyer_email !== false;
  const statutEmail = reponse.headers.get("x-releve-email");
  if (!(reponse.headers.get("content-type") || "").toLowerCase().includes("application/pdf") ||
      statutEmail !== (emailEnvoye ? "sent" : "skipped")) {
    throw new Error(emailEnvoye
      ? "Le relevé et sa copie par e-mail n'ont pas pu être confirmés. Vérifiez votre boîte e-mail avant de réessayer."
      : "Le téléchargement du relevé n'a pas pu être confirmé. Réessayez dans quelques instants.");
  }
  const disposition = reponse.headers.get("content-disposition") || "";
  const nom = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  return {
    blob: await reponse.blob(),
    fileName: nom ? nom.replace(/[\\/\r\n]/g, "-") : "releve-remuneration.pdf",
  };
}
