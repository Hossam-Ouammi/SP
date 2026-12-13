const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const puppeteer = require("puppeteer");
const { construireHtmlReleveRemuneration } = require("../utils/remuneration-statement");

const base = {
  handlerPublicId: "HD-001",
  professeurPublicId: "PR-007",
  referenceReleve: "REL-HD-001-00001",
  periodeLabel: "Du 1er au 30 novembre 2026 inclus",
  dateGenerationLabel: "10 décembre 2026 à 15:30",
  // Deliberately ignored: the document identifies accounts only by public ID.
  handlerNom: "NOM-HANDLER-CONFIDENTIEL",
  professeurNom: "NOM-PROF-CONFIDENTIEL",
};
const lignes = [
  { date: "2026-11-03", heure_debut: "16:00", heure_fin: "17:30", etudiant: "Noah Dupont", parent: "Zahra Dupont", matiere: "Mathématiques", duree_minutes: 90, est_gratuite: false, tarif_horaire: 90, montant: 135 },
  { date: "2026-11-04", heure_debut: "09:00", heure_fin: "09:30", etudiant: "Lina Martin", parent: "Nadia Martin", matiere: "Physique-chimie", duree_minutes: 30, est_gratuite: true, tarif_horaire: 90, montant: 45 },
  { date: "2026-11-06", heure_debut: "18:00", heure_fin: "19:00", etudiant: "Adam Bernard", parent: "Rachid Bernard", matiere: "Python & algorithmique", duree_minutes: 60, est_gratuite: false, tarif_horaire: 120, montant: 120 },
];
const totaux = { nombre_seances: 3, nombre_payantes: 2, nombre_essais: 1, duree_minutes: 180, duree_payante_minutes: 150, duree_essai_minutes: 30, montant_total: 255 };
const optionsPdf = {
  format: "A4", printBackground: true, preferCSSPageSize: true,
  margin: { top: "0", right: "0", bottom: "0", left: "0" },
  displayHeaderFooter: true,
  headerTemplate: "<span></span>",
  footerTemplate: '<div style="font:9px Arial,sans-serif;color:#706a71;width:100%;display:flex;justify-content:space-between;padding:0 12mm"><span>Gestion SP | Relevé de rémunération</span><span>Page <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
};

(async () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), "sp-remuneration-pdf-"));
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const externe = [];
    page.on("request", request => { if (/^https?:/.test(request.url())) externe.push(request.url()); });
    await page.setContent(construireHtmlReleveRemuneration({ ...base, lignes, totaux }));
    const texte = await page.$eval("body", body => body.textContent);
    for (const attendu of ["HD-001", "PR-007", "REL-HD-001-00001", "Noah", "Zahra", "Lina", "Nadia", "Adam", "Rachid", "255,00", "3 séances", "3 h", "1 séance | 30 min"]) assert.ok(texte.includes(attendu), attendu);
    for (const absent of ["Dupont", "Martin", "Bernard", "NOM-HANDLER-CONFIDENTIEL", "NOM-PROF-CONFIDENTIEL",
      "Le montant de chaque séance payante", "Les séances d'essai sont comptabilisées", "Heure du Maroc", "Montants en dirhams (DH)"]) assert.ok(!texte.includes(absent), absent);
    const essai = await page.$$eval("tbody tr", rows => [...rows[1].cells].map(cell => cell.textContent.trim()));
    assert.deepEqual(essai.slice(-2), ["0,00", "0,00"], "Essai contributes neither a rate nor an amount");
    assert.equal(essai[5], "Essai");
    assert.equal(await page.$$eval("script, img[src^='http'], link[href^='http']", nodes => nodes.length), 0);
    assert.deepEqual(externe, []);
    await page.emulateMediaType("screen");
    await page.pdf({ ...optionsPdf, path: path.join(dossier, "releve-une-page.pdf") });

    const dangereuses = [{ ...lignes[0], etudiant: '<script>alert("x")</script> Nom', parent: '<img src="https://example.com" onerror="alert(1)">', matiere: '<img src="https://example.com" onerror="alert(1)">' }];
    await page.setContent(construireHtmlReleveRemuneration({ ...base, professeurPublicId: "HD-<002>", lignes: dangereuses, totaux }));
    assert.equal(await page.$$eval("script, img", nodes => nodes.length), 0, "Dynamic HTML is escaped");
    assert.ok((await page.$eval("body", body => body.textContent)).includes("HD-<002>"));
    assert.deepEqual(externe, []);

    const longues = Array.from({ length: 88 }, (_, index) => ({ ...lignes[index % 3], matiere: index % 4 ? lignes[index % 3].matiere : "Mathématiques, préparation aux examens et accompagnement méthodologique", etudiant: "Benjamin-Alexandre NomTrèsLongQuiDoitResterPrivé" }));
    const totauxLongs = { nombre_seances: 88, nombre_payantes: 59, nombre_essais: 29, duree_minutes: 5310, duree_payante_minutes: 4440, duree_essai_minutes: 870, montant_total: 7530 };
    await page.setContent(construireHtmlReleveRemuneration({ ...base, lignes: longues, totaux: totauxLongs }));
    assert.equal(await page.$$eval("tbody tr", rows => rows.length), 88);
    assert.ok(!(await page.$eval("body", body => body.textContent)).includes("NomTrèsLongQuiDoitResterPrivé"));
    await page.pdf({ ...optionsPdf, path: path.join(dossier, "releve-plusieurs-pages.pdf") });
    execFileSync("python", ["-c", `import fitz, pathlib, sys\np=pathlib.Path(sys.argv[1])\na=fitz.open(p/'releve-une-page.pdf')\nassert len(a)==1, len(a)\na[0].get_pixmap(matrix=fitz.Matrix(1.3,1.3)).save(p/'une-page.png')\nb=fitz.open(p/'releve-plusieurs-pages.pdf')\nassert len(b)>2, len(b)\nfor i,page in enumerate(b):\n text=page.get_text()\n assert 'Étudiant' in text and 'Montant' in text, (i,text)\n assert ('Page '+str(i+1)+' / '+str(len(b))) in text, (i,text[-200:])\n assert all(block[1]>=30 and block[3]<=page.rect.height-10 for block in page.get_text('blocks')), i\n if i in [0,1,len(b)-1]: page.get_pixmap(matrix=fitz.Matrix(1.3,1.3)).save(p/('plusieurs-pages-'+str(i+1)+'.png'))\nprint('PDF pages:',len(a),len(b))`, dossier], { stdio: "inherit" });
    console.log(`Relevé PDF: PASS (identifiers, first names, trials, escaping, one/multiple pages). Visuals: ${dossier}`);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
