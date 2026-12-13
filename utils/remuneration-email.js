const { creerTransportSmtp, smtpEstConfigure } = require("./account-email");
const { ACCOUNT_EMAIL_FROM } = require("../config/account-lifecycle.config");
const { BACKUP_SEANCES_EMAIL_FROM, SMTP_USER } = require("../config/backup.config");

function echapperHtml(valeur) {
  return String(valeur ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function estAdresseUniqueValide(valeur) {
  return typeof valeur === "string" && valeur.length <= 254 &&
    !/[\r\n]/.test(valeur) &&
    /^[^\s@<>,;:"\\()[\]\x00-\x1f\x7f]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(valeur.trim());
}

function adresseAcceptee(valeur) {
  return String(typeof valeur === "string" ? valeur : valeur?.address || "")
    .trim().toLowerCase();
}

/**
 * Sends only the authenticated Handler's copy. The attachment is the exact
 * in-memory PDF returned by the controller, with no outbox or delivery ledger.
 */
async function envoyerCopieReleveRemuneration({
  email,
  handlerPublicId,
  professeurPublicId,
  referenceReleve,
  periodeLabel,
  dateGenerationLabel,
  nombreSeances,
  montantTotal,
  nomFichier,
  pdf,
}) {
  if (!estAdresseUniqueValide(email)) {
    return { envoye: false, raison: "destinataire-invalide" };
  }
  if (!Buffer.isBuffer(pdf) || pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    return { envoye: false, raison: "pdf-invalide" };
  }
  if (!Number.isInteger(nombreSeances) || nombreSeances < 0 ||
      !Number.isFinite(montantTotal) || montantTotal < 0) {
    return { envoye: false, raison: "releve-invalide" };
  }
  if (!smtpEstConfigure()) {
    return { envoye: false, raison: "smtp-non-configure" };
  }

  const destinataire = email.trim();
  const identifiantHandler = String(handlerPublicId || "").trim();
  const identifiantProfesseur = String(professeurPublicId || "").trim();
  const reference = String(referenceReleve || "").trim();
  const periode = String(periodeLabel || "").trim();
  const generation = String(dateGenerationLabel || "").trim();
  const montant = new Intl.NumberFormat("fr-MA", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(montantTotal) + " DH";
  const fichier = String(nomFichier || "releve-remuneration.pdf")
    .replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 180).replace(/\.pdf$/i, "") + ".pdf";
  const sujetProfesseur = identifiantProfesseur.replace(/[\r\n\x00-\x1f\x7f]/g, "").slice(0, 80);
  const lignes = [
    ["Référence", reference],
    ["Handler / équipe", identifiantHandler],
    ["Professeur", identifiantProfesseur],
    ["Période", periode],
    ["Généré le", generation],
    ["Séances réalisées", String(nombreSeances)],
    ["Total du relevé", montant],
  ];
  const texte = "Bonjour,\n\n" +
    "Vous trouverez en pièce jointe une copie du relevé de rémunération que vous venez de télécharger depuis Monétisation.\n\n" +
    lignes.map(([libelle, valeur]) => `${libelle} : ${valeur}`).join("\n") +
    "\n\nLe document récapitule les séances réalisées sur la période et les tarifs appliqués à chaque séance. Les séances d’essai sont incluses avec un montant de 0 DH.\n\n" +
    "Vous pouvez transmettre cette pièce jointe au professeur.\n\nGestion SP";
  const html = '<div style="font-family:Arial,sans-serif;color:#30303b;line-height:1.55;max-width:580px;margin:auto">' +
    '<p style="color:#bd3847;font-weight:700">Gestion SP</p>' +
    '<h1 style="font-size:20px;margin:0 0 16px">Votre relevé de rémunération</h1>' +
    '<p>Bonjour,</p><p>Voici une copie du relevé que vous venez de télécharger depuis Monétisation.</p>' +
    '<table role="presentation" style="border-collapse:collapse;width:100%;background:#f7f3f1">' +
    lignes.map(([libelle, valeur]) => '<tr><td style="padding:7px 12px;color:#655e67;vertical-align:top">' +
      echapperHtml(libelle) + '</td><td style="padding:7px 12px;vertical-align:top">' + echapperHtml(valeur) + '</td></tr>').join("") +
    '</table><p>Le document récapitule les séances réalisées sur la période et les tarifs appliqués à chaque séance. Les séances d’essai sont incluses avec un montant de 0 DH.</p>' +
    '<p>Vous pouvez transmettre la pièce jointe au professeur.</p></div>';

  let transport;
  try {
    transport = creerTransportSmtp();
    if (!transport) return { envoye: false, raison: "smtp-non-configure" };
    // Keep the shared TLS/authentication configuration. Limit idle SMTP waits
    // on this interactive export, before its connection is created by sendMail.
    if (transport.transporter?.options) {
      Object.assign(transport.transporter.options, {
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
      });
    }
    const info = await transport.sendMail({
      from: ACCOUNT_EMAIL_FROM || BACKUP_SEANCES_EMAIL_FROM || SMTP_USER,
      to: destinataire,
      subject: `Votre relevé de rémunération - ${reference} - ${sujetProfesseur}`,
      text: texte,
      html,
      disableFileAccess: true,
      disableUrlAccess: true,
      attachments: [{ filename: fichier, content: pdf, contentType: "application/pdf" }],
    });
    const accepte = Array.isArray(info?.accepted) && info.accepted.some(
      adresse => adresseAcceptee(adresse) === destinataire.toLowerCase()
    );
    if (!accepte || info?.rejected?.length || info?.pending?.length) {
      return { envoye: false, raison: "envoi-refuse" };
    }
    return { envoye: true };
  } catch (error) {
    // SMTP errors may contain envelope addresses or remote server details.
    // Return a delivery state without storing or logging the document/recipient.
    return { envoye: false, raison: "envoi-echoue" };
  } finally {
    try { transport?.close?.(); } catch (error) { /* No persistent transport. */ }
  }
}

module.exports = { envoyerCopieReleveRemuneration };
