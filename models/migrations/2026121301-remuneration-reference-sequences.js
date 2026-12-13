module.exports = {
  version: "2026121301-remuneration-reference-sequences",
  description: "Compteur persistant des références de relevés envoyés par Handler",
  async up({ run }) {
    await run(`
      CREATE TABLE IF NOT EXISTS references_releves_remuneration (
        handler_id INTEGER PRIMARY KEY REFERENCES utilisateurs(id) ON DELETE CASCADE,
        dernier_numero INTEGER NOT NULL DEFAULT 0 CHECK (dernier_numero >= 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  },
};
