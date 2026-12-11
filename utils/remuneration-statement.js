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

function construireHtmlReleveRemuneration({
  handlerPublicId,
  professeurPublicId,
  periodeLabel,
  dateGenerationLabel,
  lignes = [],
  totaux = {},
}) {
  const lignesHtml = lignes.map((ligne) => {
    const essai = ligne.est_gratuite === true || Number(ligne.est_gratuite) === 1;
    const prenom = String(ligne.etudiant ?? "").trim().split(/\s+/)[0] || "-";
    return `<tr>
      <td class="date">${echapperHtml(dateCourte(ligne.date))}</td>
      <td class="horaire">${echapperHtml(ligne.heure_debut)}<br><span class="fin">${echapperHtml(ligne.heure_fin)}</span></td>
      <td>${echapperHtml(prenom)}</td>
      <td>${echapperHtml(ligne.matiere || "-")}</td>
      <td class="type${essai ? " essai" : ""}">${essai ? "Essai" : "Payante"}</td>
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
    html { color: #28252d; background: #fff; font-family: Arial, Helvetica, sans-serif; font-size: 9pt; line-height: 1.45; }
    body { margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .marque { display: flex; align-items: center; gap: 7px; margin-bottom: 18px; font-size: 12pt; font-weight: 700; }
    .marque svg { width: 23px; height: 25px; }
    .marque em { color: #bd3847; font-style: normal; }
    .entete { border-bottom: 2px solid #bd3847; padding-bottom: 16px; margin-bottom: 16px; break-inside: avoid; }
    .titre-ligne { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
    h1 { font-size: 22pt; line-height: 1.15; font-weight: 700; letter-spacing: -.5px; margin: 0; }
    .devise { color: #655e67; font-size: 8pt; white-space: nowrap; }
    .periode { margin: 8px 0 0; font-size: 10pt; }
    .identites { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 18px; }
    .identite { padding-bottom: 9px; border-bottom: 1px solid #ddd4d1; }
    .libelle { display: block; color: #655e67; font-size: 8pt; margin-bottom: 3px; }
    .identite strong { font-size: 12pt; font-weight: 600; overflow-wrap: anywhere; }
    .generation { margin: 0 0 13px; color: #655e67; font-size: 8pt; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 8.5pt; }
    thead { display: table-header-group; break-inside: avoid; page-break-inside: avoid; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    th { background: #f5efed; color: #514b55; text-align: left; font-weight: 600; font-size: 7.5pt; line-height: 1.3; padding: 8px 5px; border-top: 1px solid #ddd4d1; border-bottom: 1px solid #c6b7b1; vertical-align: middle; }
    td { padding: 8px 5px; border-bottom: 1px solid #e8e0dd; vertical-align: top; overflow-wrap: anywhere; }
    tbody tr:nth-child(even) { background: #fcfaf9; }
    .date { white-space: nowrap; }
    .horaire, .duree { white-space: nowrap; }
    .fin { color: #655e67; }
    .type { font-size: 8pt; }
    .essai { color: #655e67; }
    .nombre { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .montant { font-weight: 600; }
    .vide { text-align: center; padding: 20px 10px; color: #655e67; }
    .recapitulatif { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 24px; margin-top: 18px; padding-top: 14px; border-top: 1px solid #c6b7b1; break-inside: avoid; page-break-inside: avoid; }
    .chiffres { display: grid; gap: 4px; }
    .chiffre { display: flex; gap: 12px; justify-content: space-between; max-width: 300px; }
    .chiffre span { color: #655e67; }
    .chiffre strong { font-weight: 500; white-space: nowrap; }
    .chiffre.total { border-top: 1px solid #e8e0dd; padding-top: 5px; margin-top: 2px; }
    .chiffre.total span, .chiffre.total strong { color: #28252d; font-weight: 600; }
    .total-montant { text-align: right; align-self: end; }
    .total-montant .libelle { font-size: 8.5pt; }
    .total-montant strong { display: block; color: #a32a3b; font-size: 22pt; line-height: 1.2; white-space: nowrap; letter-spacing: -.4px; }
    .total-montant small { font-size: 10pt; font-weight: 500; letter-spacing: 0; }
    .note { margin: 18px 0 0; color: #655e67; font-size: 8pt; line-height: 1.5; break-inside: avoid; page-break-inside: avoid; }
  </style>
</head>
<body>
  <header class="entete">
    <div class="marque">${marqueSuperprof}<span>Gestion <em>Superprof</em></span></div>
    <div class="titre-ligne"><h1>Relevé de rémunération</h1><span class="devise">Montants en dirhams (DH)</span></div>
    <p class="periode">${echapperHtml(periodeLabel)}</p>
  </header>
  <section class="identites" aria-label="Comptes concernés">
    <div class="identite"><span class="libelle">Équipe / Handler</span><strong>${echapperHtml(handlerPublicId)}</strong></div>
    <div class="identite"><span class="libelle">Professeur</span><strong>${echapperHtml(professeurPublicId)}</strong></div>
  </section>
  <p class="generation">Émis le ${echapperHtml(dateGenerationLabel)} | Heure du Maroc</p>
  <table aria-label="Séances réalisées">
    <colgroup><col style="width:12%"><col style="width:10%"><col style="width:13%"><col style="width:20%"><col style="width:10%"><col style="width:10%"><col style="width:12%"><col style="width:13%"></colgroup>
    <thead><tr><th>Date</th><th>Début<br>Fin</th><th>Étudiant</th><th>Matière</th><th>Type</th><th>Durée</th><th class="nombre">Tarif / h<br>(DH)</th><th class="nombre">Montant<br>(DH)</th></tr></thead>
    <tbody>${lignesHtml || '<tr><td colspan="8" class="vide">Aucune séance réalisée sur cette période.</td></tr>'}</tbody>
  </table>
  <section class="recapitulatif" aria-label="Récapitulatif">
    <div class="chiffres">
      <div class="chiffre"><span>Payantes</span><strong>${echapperHtml(nombreSeances(totaux.nombre_payantes))} | ${echapperHtml(duree(totaux.duree_payante_minutes))}</strong></div>
      <div class="chiffre"><span>Essais</span><strong>${echapperHtml(nombreSeances(totaux.nombre_essais))} | ${echapperHtml(duree(totaux.duree_essai_minutes))}</strong></div>
      <div class="chiffre total"><span>Total</span><strong>${echapperHtml(nombreSeances(totaux.nombre_seances))} | ${echapperHtml(duree(totaux.duree_minutes))}</strong></div>
    </div>
    <div class="total-montant"><span class="libelle">Total de la période</span><strong>${echapperHtml(montant(totaux.montant_total))} <small>DH</small></strong></div>
  </section>
  <p class="note">Le montant de chaque séance payante correspond à sa durée et au tarif horaire qui lui est appliqué. Les séances d'essai sont comptabilisées à 0,00 DH.</p>
</body>
</html>`;
}

module.exports = { construireHtmlReleveRemuneration };
