const fs = require("node:fs");
const path = require("node:path");

// Embed the existing mark so rendering never needs a network request.
const marqueSuperprof = fs.readFileSync(
  path.join(__dirname, "..", "public", "superprof-official-mark.svg"),
  "utf8"
);
const formatMontant = new Intl.NumberFormat("fr-MA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function echapperHtml(valeur) {
  return String(valeur ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function montant(valeur) {
  const nombre = Number(valeur);
  return formatMontant.format(Number.isFinite(nombre) ? nombre : 0);
}

function dateCourte(valeur) {
  const texte = String(valeur ?? "");
  const correspondance = /^(\d{4})-(\d{2})-(\d{2})$/.exec(texte);
  return correspondance
    ? `${correspondance[3]}/${correspondance[2]}/${correspondance[1]}`
    : texte;
}

function duree(valeur) {
  const minutes = Math.max(0, Math.round(Number(valeur) || 0));
  const heures = Math.floor(minutes / 60);
  const reste = minutes % 60;
  if (!heures) return `${reste} min`;
  return reste ? `${heures} h ${String(reste).padStart(2, "0")}` : `${heures} h`;
}

function nombreSeances(valeur) {
  const nombre = Math.max(0, Math.round(Number(valeur) || 0));
  return `${nombre} séance${nombre > 1 ? "s" : ""}`;
}

function prenom(valeur) {
  return String(valeur ?? "").trim().split(/\s+/)[0] || "-";
}

function construireHtmlReleveRemuneration({
  handlerPublicId,
  professeurPublicId,
  referenceReleve,
  periodeLabel,
  dateGenerationLabel,
  lignes = [],
  totaux = {},
}) {
  const lignesHtml = lignes.map((ligne) => {
    const essai = ligne.est_gratuite === true || Number(ligne.est_gratuite) === 1;
    const prenomEtudiant = prenom(ligne.etudiant);
    const prenomParent = prenom(ligne.parent);
    return `<tr>
      <td class="date">${echapperHtml(dateCourte(ligne.date))}</td>
      <td class="horaire">${echapperHtml(ligne.heure_debut)}<br><span class="fin">${echapperHtml(ligne.heure_fin)}</span></td>
      <td>${echapperHtml(prenomEtudiant)}</td>
      <td>${echapperHtml(prenomParent)}</td>
      <td>${echapperHtml(ligne.matiere || "-")}</td>
      <td class="type"><span class="${essai ? "essai" : "payante"}">${essai ? "Essai" : "Payante"}</span></td>
      <td class="duree">${echapperHtml(duree(ligne.duree_minutes))}</td>
      <td class="nombre">${echapperHtml(montant(essai ? 0 : ligne.tarif_horaire))}</td>
      <td class="nombre montant">${echapperHtml(montant(essai ? 0 : ligne.montant))}</td>
    </tr>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Relevé de rémunération - ${echapperHtml(professeurPublicId)}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 13mm 12mm 16mm;
    }
    * { box-sizing: border-box; }
    html { color: #302b32; background: #fff; font-family: Arial, Helvetica, sans-serif; font-size: 9pt; line-height: 1.45; }
    body { margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .marque { display: flex; align-items: center; gap: 7px; margin-bottom: 16px; font-size: 12pt; font-weight: 700; }
    .marque svg { width: 23px; height: 25px; }
    .marque em { color: #ee5656; font-style: normal; }
    .entete { background: #fff7f5; border: 1px solid #f4dfdb; border-top: 4px solid #ff6363; border-radius: 12px; padding: 13px 17px 14px; margin-bottom: 16px; break-inside: avoid; }
    .titre-ligne { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; }
    h1 { color: #302b32; font-size: 21pt; line-height: 1.15; font-weight: 700; letter-spacing: -.45px; margin: 0; }
    .reference { color: #ad3543; background: #fff; border: 1px solid #f1c9c6; border-radius: 999px; padding: 5px 10px; font-size: 8pt; font-weight: 700; white-space: nowrap; }
    .periode { color: #655e67; margin: 8px 0 0; font-size: 10pt; }
    .identites { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 14px; }
    .identite { background: #fbf9f8; border: 1px solid #eee6e3; border-radius: 9px; padding: 9px 12px; }
    .libelle { display: block; color: #655e67; font-size: 8pt; margin-bottom: 3px; }
    .identite strong { font-size: 12pt; font-weight: 600; overflow-wrap: anywhere; }
    .generation { margin: 0 0 10px; color: #655e67; font-size: 8pt; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 8.5pt; }
    thead { display: table-header-group; break-inside: avoid; page-break-inside: avoid; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    th { background: #f8efed; color: #514b55; text-align: left; font-weight: 700; font-size: 7.2pt; line-height: 1.3; padding: 8px 4px; border-top: 1px solid #eadbd7; border-bottom: 1px solid #d5c2bd; vertical-align: middle; }
    th:first-child { border-radius: 7px 0 0 0; }
    th:last-child { border-radius: 0 7px 0 0; }
    td { padding: 7px 4px; border-bottom: 1px solid #eee8e5; vertical-align: top; overflow-wrap: anywhere; }
    tbody tr:nth-child(even) { background: #fdfaf9; }
    .date { white-space: nowrap; }
    .horaire, .duree { white-space: nowrap; }
    .fin { color: #655e67; }
    .type span { display: inline-block; border-radius: 999px; padding: 3px 6px; font-size: 7pt; line-height: 1.2; font-weight: 700; white-space: nowrap; }
    .payante { color: #a43544; background: #fff0ed; }
    .essai { color: #655e67; background: #f0edef; }
    .nombre { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .montant { font-weight: 600; }
    .vide { text-align: center; padding: 20px 10px; color: #655e67; }
    .recapitulatif { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 24px; margin-top: 16px; padding: 13px 15px; border: 1px solid #f0e2de; border-radius: 10px; background: #fff9f7; break-inside: avoid; page-break-inside: avoid; }
    .chiffres { display: grid; gap: 4px; }
    .chiffre { display: flex; gap: 12px; justify-content: space-between; max-width: 300px; }
    .chiffre span { color: #655e67; }
    .chiffre strong { font-weight: 500; white-space: nowrap; }
    .chiffre.total { border-top: 1px solid #e8e0dd; padding-top: 5px; margin-top: 2px; }
    .chiffre.total span, .chiffre.total strong { color: #28252d; font-weight: 600; }
    .total-montant { text-align: right; align-self: end; }
    .total-montant .libelle { font-size: 8.5pt; }
    .total-montant strong { display: block; color: #bd3847; font-size: 22pt; line-height: 1.2; white-space: nowrap; letter-spacing: -.4px; }
    .total-montant small { font-size: 10pt; font-weight: 500; letter-spacing: 0; }
    .pied { display: flex; justify-content: space-between; gap: 12px; margin-top: 10px; color: #81777c; font-size: 7.5pt; break-inside: avoid; }
  </style>
</head>
<body>
  <header class="entete">
    <div class="marque">${marqueSuperprof}<span>Gestion <em>Superprof</em></span></div>
    <div class="titre-ligne"><h1>Relevé de rémunération</h1><span class="reference">Réf. ${echapperHtml(referenceReleve)}</span></div>
    <p class="periode">${echapperHtml(periodeLabel)}</p>
  </header>
  <section class="identites" aria-label="Comptes concernés">
    <div class="identite"><span class="libelle">Équipe / Handler</span><strong>${echapperHtml(handlerPublicId)}</strong></div>
    <div class="identite"><span class="libelle">Professeur</span><strong>${echapperHtml(professeurPublicId)}</strong></div>
  </section>
  <p class="generation">Émis le ${echapperHtml(dateGenerationLabel)}</p>
  <table aria-label="Séances réalisées">
    <colgroup><col style="width:10%"><col style="width:9%"><col style="width:10%"><col style="width:10%"><col style="width:17%"><col style="width:8%"><col style="width:8%"><col style="width:14%"><col style="width:14%"></colgroup>
    <thead><tr><th>Date</th><th>Début<br>Fin</th><th>Étudiant</th><th>Parent</th><th>Matière</th><th>Type</th><th>Durée</th><th class="nombre">Tarif / h<br>DH</th><th class="nombre">Montant<br>DH</th></tr></thead>
    <tbody>${lignesHtml || '<tr><td colspan="9" class="vide">Aucune séance réalisée sur cette période.</td></tr>'}</tbody>
  </table>
  <section class="recapitulatif" aria-label="Récapitulatif">
    <div class="chiffres">
      <div class="chiffre"><span>Payantes</span><strong>${echapperHtml(nombreSeances(totaux.nombre_payantes))} | ${echapperHtml(duree(totaux.duree_payante_minutes))}</strong></div>
      <div class="chiffre"><span>Essais</span><strong>${echapperHtml(nombreSeances(totaux.nombre_essais))} | ${echapperHtml(duree(totaux.duree_essai_minutes))}</strong></div>
      <div class="chiffre total"><span>Total</span><strong>${echapperHtml(nombreSeances(totaux.nombre_seances))} | ${echapperHtml(duree(totaux.duree_minutes))}</strong></div>
    </div>
    <div class="total-montant"><span class="libelle">Total de la période</span><strong>${echapperHtml(montant(totaux.montant_total))} <small>DH</small></strong></div>
  </section>
  <div class="pied"><span>Document préparé pour le suivi des règlements.</span><span>${echapperHtml(referenceReleve)}</span></div>
</body>
</html>`;
}

module.exports = { construireHtmlReleveRemuneration };
