const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const nodemailer = require("nodemailer");

const originalTransport = nodemailer.createTransport;
const originalWriteFile = fs.writeFile;
const originalMkdir = fs.mkdir;
const originalEnv = { ...process.env };
let messages = [];
let transports = [];
let livraison = async message => ({ accepted: [message.to], rejected: [], pending: [] });

function charger({ smtp = true } = {}) {
  process.env.NODE_ENV = "test";
  process.env.SMTP_HOST = smtp ? "smtp.example.test" : "";
  process.env.SMTP_USER = smtp ? "sender@example.test" : "";
  process.env.SMTP_PASS = smtp ? "fake-test-secret" : "";
  process.env.ACCOUNT_EMAIL_FROM = "Gestion SP <sender@example.test>";
  process.env.ACCOUNT_EMAIL_DRY_RUN = "true";
  for (const module of ["../config/backup.config", "../config/account-lifecycle.config",
    "../utils/account-email", "../utils/remuneration-email"]) delete require.cache[require.resolve(module)];
  return require("../utils/remuneration-email").envoyerCopieReleveRemuneration;
}

const pdf = Buffer.from("%PDF-1.7\nThe same bytes for email and download\n%%EOF");
const donnees = {
  email: "handler@example.test", handlerPublicId: "HD-001", professeurPublicId: "PR-002",
  referenceReleve: "REL-HD-001-00001",
  periodeLabel: "Du 01/11/2026 au 30/11/2026", dateGenerationLabel: "10/12/2026 à 12:00",
  nombreSeances: 3, montantTotal: 255, nomFichier: "releve-HD-001-PR-002-2026-11.pdf", pdf,
};

async function main() {
  nodemailer.createTransport = options => {
    const transport = {
      transporter: { options: { ...options } }, closed: false,
      async sendMail(message) { messages.push(message); return livraison(message); },
      close() { transport.closed = true; },
    };
    transports.push(transport);
    return transport;
  };
  fs.writeFile = async () => { throw new Error("No document or outbox writes are allowed"); };
  fs.mkdir = async () => { throw new Error("No document or outbox directories are allowed"); };

  let envoyer = charger();
  assert.deepEqual(await envoyer(donnees), { envoye: true });
  const message = messages[0];
  assert.equal(message.to, donnees.email);
  assert.equal(message.from, process.env.ACCOUNT_EMAIL_FROM);
  assert.equal(message.attachments.length, 1);
  assert.strictEqual(message.attachments[0].content, pdf, "The downloaded PDF is attached without re-creation");
  assert.equal(message.attachments[0].filename, donnees.nomFichier);
  assert.equal(message.attachments[0].contentType, "application/pdf");
  assert.equal(message.disableFileAccess, true);
  assert.equal(message.disableUrlAccess, true);
  for (const valeur of [donnees.referenceReleve, donnees.handlerPublicId, donnees.professeurPublicId, donnees.periodeLabel,
    donnees.dateGenerationLabel, "3", "255,00 DH", "0 DH"]) {
    assert.ok(message.text.includes(valeur), `Explanatory text includes ${valeur}`);
    assert.ok(message.html.includes(valeur), `Explanatory HTML includes ${valeur}`);
  }
  assert.ok(message.subject.includes(donnees.referenceReleve));
  assert.equal(transports[0].transporter.options.connectionTimeout, 10000);
  assert.equal(transports[0].transporter.options.socketTimeout, 20000);
  assert.equal(transports[0].closed, true);

  assert.deepEqual(await envoyer({ ...donnees, periodeLabel: '<img src="https://evil.test/x">' }), { envoye: true });
  assert.ok(messages.at(-1).html.includes("&lt;img"));
  assert.equal(messages.at(-1).html.includes('<img src="https://evil.test/x">'), false);

  let totalAvant = messages.length;
  for (const email of ["handler@example.test,other@example.test", "handler@example.test;other@example.test",
    "Handler <handler@example.test>", "handler@example.test\r\nBcc:other@example.test", "handler@example.test\n", [donnees.email], "invalid"]) {
    assert.deepEqual(await envoyer({ ...donnees, email }), { envoye: false, raison: "destinataire-invalide" });
  }
  assert.equal(messages.length, totalAvant);
  assert.deepEqual(await envoyer({ ...donnees, pdf: Buffer.from("not a PDF") }), { envoye: false, raison: "pdf-invalide" });
  assert.deepEqual(await envoyer({ ...donnees, montantTotal: NaN }), { envoye: false, raison: "releve-invalide" });
  assert.equal(messages.length, totalAvant);

  for (const retour of [
    {}, { accepted: ["other@example.test"] }, { accepted: [donnees.email], rejected: [donnees.email] },
    { accepted: [donnees.email], pending: [donnees.email] },
  ]) {
    livraison = async () => retour;
    assert.deepEqual(await envoyer(donnees), { envoye: false, raison: "envoi-refuse" });
  }
  livraison = async () => ({ accepted: [{ address: "HANDLER@EXAMPLE.TEST" }] });
  assert.deepEqual(await envoyer(donnees), { envoye: true }, "SMTP may return accepted address objects");
  livraison = async () => { throw new Error("SMTP secret or address that must not be logged"); };
  assert.deepEqual(await envoyer(donnees), { envoye: false, raison: "envoi-echoue" });
  assert.ok(transports.every(transport => transport.closed));

  totalAvant = messages.length;
  envoyer = charger({ smtp: false });
  assert.deepEqual(await envoyer(donnees), { envoye: false, raison: "smtp-non-configure" });
  assert.equal(messages.length, totalAvant, "Missing SMTP never pretends the copy was sent");
  console.log("remuneration email: PASS (exact attachment, single recipient, escaping, accepted delivery, failures, no storage)");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  nodemailer.createTransport = originalTransport;
  fs.writeFile = originalWriteFile;
  fs.mkdir = originalMkdir;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});
