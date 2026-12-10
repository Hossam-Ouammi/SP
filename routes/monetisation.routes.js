const express = require("express");

const {
  recupererMonetisation,
  telechargerReleveMonetisation,
  telechargerReleveRemuneration,
} = require("../controllers/monetisation.controller");
const {
  verifierAuthentification,
  verifierCompteSecurise,
  verifierAccesMonetisation,
} = require("../middleware/auth.middleware");
const {
  chargerScopeAcces,
  verifierScopeHandlerCourant,
  verifierRoleHandler,
} = require("../middleware/scope.middleware");

const router = express.Router();

router.use(verifierAuthentification);
router.use(verifierCompteSecurise);
router.use(chargerScopeAcces, verifierScopeHandlerCourant);
router.use(verifierAccesMonetisation);

router.get("/releve", telechargerReleveMonetisation);
router.post("/releve", verifierRoleHandler, telechargerReleveRemuneration);
router.get("/", recupererMonetisation);

module.exports = router;
