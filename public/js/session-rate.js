export function obtenirTarifParDefautSeance({
  equipe, intervenantId, matiere, date, heureDebut = "00:00",
  fuseauHoraire = "Africa/Casablanca",
}) {
  const realisateur = equipe?.intervenants?.find((item) => Number(item.id) === Number(intervenantId));
  const cle = (valeur) => String(valeur || "").normalize("NFKC")
    .replace(/\s+/g, " ").trim().toLocaleLowerCase("fr-FR");
  if (!realisateur || !cle(matiere)) return null;
  const instant = `${date}T${heureDebut}:00`;
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: fuseauHoraire, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const heureLocale = (valeur) => format.format(new Date(valeur)).replace(" ", "T");
  const tarif = equipe.tarifs?.find((item) =>
    Number(item.intervenant_id) === Number(intervenantId) && cle(item.matiere) === cle(matiere) &&
    heureLocale(item.effectif_depuis) <= instant &&
    (!item.effectif_jusqua || heureLocale(item.effectif_jusqua) > instant)
  );
  return tarif ? Number(tarif.tarif_horaire) : Number(realisateur.tarif_horaire) > 0
    ? Number(realisateur.tarif_horaire) : 90;
}
