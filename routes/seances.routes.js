const express = require("express");

const {
  recupererToutesLesSeances,
  recupererOptionsSeances,
  recupererUneSeance,
  ajouterSeance,
  dupliquerSeance,
  repeterSeance,
  modifierSeance,
  modifierTarifSeance,
  deplacerSeance,
  redimensionnerSeance,
  changerStatutSeance,
  supprimerUneSeance,
} = require("../controllers/seances.controller");
const {
  verifierAuthentification,
  verifierCompteSecurise,
  verifierModeEcritureAutorise,
} = require("../middleware/auth.middleware");
const {
  chargerScopeAcces,
  verifierScopeHandlerCourant,
} = require("../middleware/scope.middleware");
const { notifierMiseAJourApplication } = require("../utils/realtime-route");

const router = express.Router();

router.use(verifierAuthentification);
router.use(verifierCompteSecurise);
router.use(chargerScopeAcces);
router.use(verifierScopeHandlerCourant);

router.get("/", recupererToutesLesSeances);
router.get("/options", recupererOptionsSeances);
router.get("/:id", recupererUneSeance);
router.post("/", verifierModeEcritureAutorise, notifierMiseAJourApplication(ajouterSeance, "seances"));
router.post("/:id/dupliquer", verifierModeEcritureAutorise, notifierMiseAJourApplication(dupliquerSeance, "seances"));
router.post("/:id/repeter", verifierModeEcritureAutorise, notifierMiseAJourApplication(repeterSeance, "seances"));
router.put(
  "/:id",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(modifierSeance, "seances")
);
router.patch(
  "/:id/tarif",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(modifierTarifSeance, "seances")
);
router.patch(
  "/:id/duree",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(redimensionnerSeance, "seances")
);
router.patch(
  "/:id/horaire",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(deplacerSeance, "seances")
);
router.patch(
  "/:id/statut",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(changerStatutSeance, "seances")
);
router.delete(
  "/:id",
  verifierModeEcritureAutorise,
  notifierMiseAJourApplication(supprimerUneSeance, "seances")
);

module.exports = router;
