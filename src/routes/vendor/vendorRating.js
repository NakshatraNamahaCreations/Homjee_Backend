
const express = require("express");
const router = express.Router();
const vendorRatingController = require("../../controllers/vendor/vendorRating");


router.post("/vendor-ratings/add", vendorRatingController.addVendorRating);
router.get("/vendor-ratings/get", vendorRatingController.getVendorRating);

// GET /api/ratings/vendor/:vendorId/latest?limit=50
router.get("/vendor-ratings/:vendorId/latest", vendorRatingController.getLatestRatingsByVendorId);
router.get("/overall-ratings/vendor/:vendorId", vendorRatingController.getVendorOverallRatings);
// Pending points #7 — bulk last-50 average for the admin vendor list.
router.get("/average-ratings", vendorRatingController.getVendorsAverageRatings);

module.exports = router;
