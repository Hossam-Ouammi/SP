const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const ejs = require("ejs");
const puppeteer = require("puppeteer");

(async () => {
  const root = path.resolve(__dirname, "..");
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const html = ejs.render(read("views/index.ejs"), { user: {}, loginUsername: "", loginError: "" })
    .replace(/<script[\s\S]*?<\/script>/g, "").replace(/<link[^>]*>/g, "");
  const requests = [];
  let responseMode = "ok";
  let releaseFirstResponse;
  let firstRequestArrived;
  const firstRequest = new Promise(resolve => { firstRequestArrived = resolve; });
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(html);
    }
    if (pathname === "/js/offline.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end("export async function requeteAvecOffline(url, options, send) { return send(); }");
    }
    if (["/js/http.js", "/js/seances.js"].includes(pathname)) {
      res.setHeader("Content-Type", "text/javascript");
      return res.end(read("public" + pathname));
    }
    if (pathname === "/api/auth/me") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("X-CSRF-Token", "csrf-export-test");
      return res.end("{}");
    }
    if (pathname === "/api/monetisation/releve") {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, headers: req.headers, body: JSON.parse(body) });
      const mode = responseMode;
      if (requests.length === 1) {
        await new Promise(resolve => { releaseFirstResponse = resolve; firstRequestArrived(); });
      }
      if (mode !== "ok") {
        res.statusCode = mode === "smtp" ? 503 : 403;
        res.setHeader("Content-Type", "application/json");
        return res.end(JSON.stringify({ message: mode === "smtp"
          ? "La copie par e-mail n'a pas pu être envoyée. Réessayez plus tard."
          : "Le relevé est réservé au Handler de cette équipe." }));
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", 'attachment; filename="releve-HD-001-PR-004.pdf"');
      res.setHeader("X-Releve-Email", JSON.parse(body).envoyer_email === false ? "skipped" : "sent");
      return res.end("%PDF-1.4\nPDF mocked for the browser transport test");
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.addStyleTag({ content: read("public/css/style.css").replace(/^\uFEFF/, "") });
    await page.evaluate(async () => {
      const http = await import("/js/http.js");
      const seances = await import("/js/seances.js");
      await http.envoyerRequete("/api/auth/me");
      window.telechargerReleveRemuneration = seances.telechargerReleveRemuneration;
      window.testOffline = { offline: false, pending: 0, syncing: false };
      window.offlineEstHorsLigne = () => window.testOffline.offline;
      window.etatOffline = async () => ({ ...window.testOffline });
      window.testToasts = [];
      window.testDownloads = [];
      window.testNavigations = [];
      window.testLogouts = 0;
      document.addEventListener("click", event => {
        const link = event.target.closest("a[download]");
        if (!link) return;
        event.preventDefault();
        window.testDownloads.push({ name: link.download, href: link.href });
      }, true);
    });
    const source = read("public/js/ui.js").replace(/^import[\s\S]*?from "[^"\n]+";\r?\n/gm, "")
      .replace('document?.addEventListener("DOMContentLoaded", initialiserApplication);', "");
    await page.addScriptTag({ content: `(function() { ${source}
      afficherToast = (message, type) => window.testToasts.push({message, type});
      gererDeconnexion = async () => { window.testLogouts++; };
      afficherSectionApplication = section => window.testNavigations.push(section);
      window.exportUI = { etat, afficherTotauxIntervenantsMonetisation,
        afficherTotauxEquipesMonetisation, mettreAJourVisibiliteResultatsMonetisation,
        masquerResultatsMonetisation, gererTelechargementReleveMonetisation };
    })();` });
    await page.evaluate(() => {
      document.getElementById("login-view").classList.add("hidden");
      document.getElementById("app-view").classList.remove("hidden");
      document.querySelectorAll(".app-section").forEach(section => section.classList.add("hidden"));
      document.getElementById("monetisation-section").classList.remove("hidden");
      const state = exportUI.etat;
      state.utilisateur = { id: 1, scope: { roles: ["handler", "professeur"] } };
      state.monetisationDateDebut = "2026-11-01";
      state.monetisationDateFin = "2026-11-30";
      state.monetisationGlobales = false;
      state.monetisationResultatsVisibles = true;
      state.monetisation = {
        intervenants: [
          { intervenant_id: 4, nom: "Professeur de mon équipe", peut_exporter_releve: true, montant_du: 255, tarifs_horaires: [90,120], seances_facturables: 2, seances_essai_faites: 1 },
          { intervenant_id: 1, nom: "Moi, dans une autre équipe", peut_exporter_releve: false, montant_du: 90, tarifs_horaires: [90], seances_facturables: 1, seances_essai_faites: 0 },
        ],
        equipes: [{ handler_id: 1, handler_nom: "Mon équipe", montant_total: 255, seances_facturables: 2, seances_essai_faites: 1 }],
      };
      document.getElementById("monetisation-date-start").value = state.monetisationDateDebut;
      document.getElementById("monetisation-date-end").value = state.monetisationDateFin;
      exportUI.afficherTotauxIntervenantsMonetisation();
      exportUI.afficherTotauxEquipesMonetisation();
      exportUI.mettreAJourVisibiliteResultatsMonetisation();
    });
    assert.equal(await page.$$eval("[data-releve-intervenant]", buttons => buttons.length), 1,
      "The Handler can export only a beneficiary from their own team");
    assert.equal(await page.$eval("#monetisation-send-email-toggle", checkbox => checkbox.checked), true,
      "Email delivery is enabled by default and can be opted out");
    assert.equal(await page.$("#monetisation-download-statement-button"), null,
      "A multi-beneficiary global download is not offered");
    await page.click('[data-releve-intervenant="4"]');
    await firstRequest;
    assert.ok(await page.$eval('[data-releve-intervenant="4"]', button => button.disabled && button.getAttribute("aria-busy") === "true"),
      JSON.stringify(await page.evaluate(() => ({ toasts: window.testToasts, busy: exportUI.etat.monetisationReleveEnCours }))));
    await page.evaluate(() => {
      const button = document.querySelector('[data-releve-intervenant="4"]');
      return exportUI.gererTelechargementReleveMonetisation(4, button);
    });
    releaseFirstResponse();
    await page.waitForFunction(() => window.testDownloads.length === 1);
    assert.equal(requests.length, 1, "Rapid duplicate clicks do not send duplicate emails");
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].headers["x-csrf-token"], "csrf-export-test");
    assert.deepEqual(requests[0].body, { mode: "custom", du: "2026-11-01", au: "2026-11-30", intervenant_ids: [4], envoyer_email: true });
    assert.equal(await page.evaluate(() => window.testDownloads[0].name), "releve-HD-001-PR-004.pdf");
    assert.match(await page.evaluate(() => window.testToasts.at(-1).message), /copie.*envoyée/);

    await page.$eval("#monetisation-send-email-toggle", checkbox => { checkbox.checked = false; });
    await page.click('[data-releve-intervenant="4"]');
    await page.waitForFunction(() => window.testDownloads.length === 2);
    assert.equal(requests.at(-1).body.envoyer_email, false, "The unchecked option is sent to the server");
    assert.equal(await page.evaluate(() => window.testToasts.at(-1).message), "Relevé téléchargé.");

    responseMode = "smtp";
    await page.$eval("#monetisation-send-email-toggle", checkbox => { checkbox.checked = true; });
    await page.click('[data-releve-intervenant="4"]');
    await page.waitForFunction(() => window.testToasts.at(-1)?.message.includes("n'a pas pu être envoyée"));
    assert.equal(await page.evaluate(() => window.testDownloads.length), 2, "SMTP failure does not claim a successful download");
    assert.ok(await page.$eval('[data-releve-intervenant="4"]', button => !button.disabled));
    responseMode = "forbidden";
    await page.click('[data-releve-intervenant="4"]');
    await page.waitForFunction(() => window.testToasts.at(-1)?.message.includes("réservé au Handler"));
    assert.equal(await page.evaluate(() => window.testNavigations.length), 0, "An export refusal leaves the monetisation page usable");
    assert.equal(await page.evaluate(() => window.testLogouts), 0);

    const previousCount = requests.length;
    await page.evaluate(() => { window.testOffline.pending = 1; });
    await page.click('[data-releve-intervenant="4"]');
    await page.waitForFunction(() => window.testToasts.at(-1)?.message.includes("synchronisation"));
    assert.equal(requests.length, previousCount, "Pending offline changes block a stale statement");
    await page.evaluate(() => { window.testOffline.pending = 0; window.testOffline.offline = true; });
    await page.click('[data-releve-intervenant="4"]');
    assert.equal(requests.length, previousCount, "Offline export is not queued");

    responseMode = "ok";
    await page.evaluate(() => { window.testOffline.offline = false; exportUI.etat.monetisationGlobales = true; });
    await page.click('[data-releve-intervenant="4"]');
    await page.waitForFunction(() => window.testDownloads.length === 3);
    assert.deepEqual(requests.at(-1).body, { mode: "global", intervenant_ids: [4], envoyer_email: true });

    for (const width of [1200, 390, 320]) {
      await page.setViewport({ width, height: 1000 });
      const overflow = await page.$eval("#monetisation-section", section => section.scrollWidth > section.clientWidth + 1);
      assert.equal(overflow, false, `Monetisation fits at ${width}px`);
      await page.screenshot({ path: path.join(os.tmpdir(), `sp-remuneration-export-${width}.png`), fullPage: true });
    }
    await page.evaluate(() => {
      exportUI.etat.utilisateur.scope.roles = ["professeur"];
      exportUI.afficherTotauxIntervenantsMonetisation();
    });
    assert.equal(await page.$$eval("[data-releve-intervenant]", buttons => buttons.length), 0,
      "A Professor does not get Handler export controls");
    await page.evaluate(() => { exportUI.masquerResultatsMonetisation(); });
    assert.ok(await page.$eval("#monetisation-results", element => element.hidden && element.hasAttribute("inert")));
    assert.deepEqual(errors, []);
    console.log("remuneration export UI: PASS (team-scoped controls, CSRF POST, periods, email errors, duplicate click guard, offline/sync, PC/mobile)");
  } finally {
    releaseFirstResponse?.();
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
