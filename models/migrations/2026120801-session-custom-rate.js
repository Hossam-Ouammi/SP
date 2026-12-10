module.exports = {
  version: "2026120801_session_custom_rate",
  description: "Tarif horaire personnalise par seance",
  async up({ all, run }) {
    const colonnes = await all("PRAGMA table_info(seances)");
    if (!colonnes.some((colonne) => colonne.name === "tarif_horaire_personnalise")) {
      await run(`ALTER TABLE seances ADD COLUMN tarif_horaire_personnalise INTEGER
        CHECK (tarif_horaire_personnalise IS NULL OR
          (typeof(tarif_horaire_personnalise) = 'integer' AND
           tarif_horaire_personnalise BETWEEN 0 AND 100000))`);
    }
  },
};
