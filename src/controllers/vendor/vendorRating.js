// controllers/vendorRatingController.js

const VendorRating = require("../../models/vendor/vendorRating");
const mongoose = require("mongoose");
const UserBooking = require("../../models/user/userBookings");
const City = require("../../models/city/City");

// #6 — resolve the city-specific Google review link for a booking. Falls back
// to null (the rating page then uses its own default link).
async function resolveCityFeedbackLink(bookingId) {
  try {
    const bk = await UserBooking.findById(bookingId)
      .select("address.city")
      .lean();
    const cityName = bk?.address?.city;
    if (!cityName) return null;
    const cityDoc = await City.findOne({
      city: new RegExp(`^\\s*${String(cityName).trim()}\\s*$`, "i"),
    }).lean();
    return cityDoc?.feedbackLink || null;
  } catch (e) {
    console.error("[rating] city feedback link lookup failed:", e?.message);
    return null;
  }
}

exports.addVendorRating = async (req, res) => {
  try {
    const { vendorId, bookingId, customerId, rating, feedback } = req.body;

    // --- STEP 1: Check if already submitted ---
    const existing = await VendorRating.findOne({ bookingId, customerId });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: "You have already submitted a rating for this booking.",
      });
    }

    // --- STEP 2: If rating is 3–5, no comment needed: auto-save + redirect
    // the customer to the public review link (#6: 3-4-5 stars → redirect). ---
    if (rating >= 3) {
      await VendorRating.create({
        vendorId,
        bookingId,
        customerId,
        rating,
        feedback: "",
        isLocked: true,
      });

      // #6 — redirect 3-4-5 star customers to the city-specific Google review
      // link saved in admin settings (City.feedbackLink).
      const googleUrl = await resolveCityFeedbackLink(bookingId);

      return res.json({
        success: true,
        redirect: true, // frontend redirects to the review link
        googleUrl, // city-specific; null → frontend uses its default
      });
    }

    // --- STEP 3: For 1–2 stars, open the comment box and save the feedback ---
    // if (rating <= 3 && (!feedback || feedback.trim().length === 0)) {
    //     return res.status(400).json({
    //         success: false,
    //         message: "Feedback is required for ratings below 4 stars.",
    //     });
    // }

    // Save low rating + feedback
    await VendorRating.create({
      vendorId,
      bookingId,
      customerId,
      rating,
      // 1–2 star ratings may come without a comment; feedback.trim() on
      // undefined crashed with "Something went wrong".
      feedback: String(feedback || "").trim(),
      isLocked: true,
    });

    return res.json({
      success: true,
      message: "Rating submitted successfully.",
    });
  } catch (error) {
    console.error("Rating Error:", error);
    res.status(500).json({
      success: false,
      message: "Something went wrong while submitting rating.",
    });
  }
};

exports.getVendorRating = async (req, res) => {
  try {
    const { vendorId, bookingId, customerId } = req.query;

    if (!vendorId || !bookingId || !customerId) {
      return res.status(400).json({
        success: false,
        message: "vendorId, bookingId and customerId are required",
      });
    }

    // Check if rating already exists
    const rating = await VendorRating.findOne({
      vendorId,
      bookingId,
      customerId,
    }).lean();

    if (!rating) {
      return res.json({
        success: true,
        exists: false,
        message: "No rating found for this booking",
      });
    }

    // Rating exists -> Lock UI in frontend
    return res.json({
      success: true,
      exists: true,
      isLocked: rating.isLocked,
      rating: rating.rating,
      feedback: rating.feedback,
      createdAt: rating.createdAt,
    });
  } catch (error) {
    console.error("Error fetching rating:", error);
    res.status(500).json({
      success: false,
      message: "Something went wrong while fetching the rating",
    });
  }
};

exports.getLatestRatingsByVendorId = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const limit = Math.min(parseInt(req.query.limit || "50", 10), 100);

    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ status: "fail", message: "Invalid vendorId" });
    }

    const data = await VendorRating.aggregate([
      { $match: { vendorId: new mongoose.Types.ObjectId(vendorId) } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: limit },

      // join customer from "users" collection (because model is mongoose.model("user", ...))
      {
        $lookup: {
          from: "users",
          localField: "customerId",
          foreignField: "_id",
          as: "customerDoc",
        },
      },
      { $unwind: { path: "$customerDoc", preserveNullAndEmptyArrays: true } },

      // join booking from UserBookings collection
      {
        $lookup: {
          from: "userbookings",
          localField: "bookingId",
          foreignField: "_id",
          as: "bookingDoc",
        },
      },
      { $unwind: { path: "$bookingDoc", preserveNullAndEmptyArrays: true } },

      // final shape: only what you asked
      {
        $project: {
          _id: 1,
          rating: 1,
          feedback: 1,
          createdAt: 1,

          customerName: {
            $ifNull: ["$customerDoc.userName", "-"],
          },

          serviceType: {
            $ifNull: ["$bookingDoc.serviceType", "-"],
          },

          bookingId: {
            $ifNull: ["$bookingDoc.bookingDetails.booking_id", "-"],
          },
        },
      },
    ]);

    return res.status(200).json({
      status: "success",
      count: data.length,
      data,
    });
  } catch (err) {
    console.error("getLatestRatingsByVendorId error:", err);
    return res.status(500).json({ status: "error", message: "Server error" });
  }
};

exports.getVendorOverallRatings = async (req, res) => {
  try {
    const { vendorId } = req.params;

    // Validate the vendorId
    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      return res.status(400).json({
        status: "fail",
        message: "Invalid vendorId",
      });
    }

    // Pending points #7 — average of the vendor's LAST 50 ratings. A vendor
    // with no ratings yet gets 0.0 (not a 404), so new vendors start at 0.0.
    const map = await lastNAverages([vendorId]);
    const r = map[String(vendorId)] || { averageRating: 0, totalRatings: 0 };
    return res.status(200).json({
      status: "success",
      data: {
        vendorId,
        totalRatings: r.totalRatings,
        averageRating: r.averageRating.toFixed(2),
      },
    });
  } catch (err) {
    console.error("getVendorOverallRatings error:", err);
    return res.status(500).json({ status: "error", message: "Server error" });
  }
};


// Pending points #7 — { vendorId: { averageRating, totalRatings } } using
// each vendor's last `n` ratings (newest first). Vendors with no ratings
// are simply absent → callers show 0.0.
async function lastNAverages(ids, n = 50) {
  const objIds = (ids || [])
    .filter((id) => mongoose.Types.ObjectId.isValid(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));
  if (!objIds.length) return {};
  const rows = await VendorRating.aggregate([
    { $match: { vendorId: { $in: objIds } } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $group: { _id: "$vendorId", ratings: { $push: "$rating" } } },
    { $project: { last: { $slice: ["$ratings", n] } } },
    {
      $project: {
        averageRating: { $avg: "$last" },
        totalRatings: { $size: "$last" },
      },
    },
  ]);
  const out = {};
  for (const r of rows) {
    out[String(r._id)] = {
      averageRating: Number(r.averageRating || 0),
      totalRatings: Number(r.totalRatings || 0),
    };
  }
  return out;
}

// GET /api/ratings/average-ratings?ids=a,b,c  → last-50 average per vendor.
exports.getVendorsAverageRatings = async (req, res) => {
  try {
    const ids = String(req.query.ids || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 500);
    const map = await lastNAverages(ids);
    const data = {};
    for (const id of ids) {
      const r = map[id] || { averageRating: 0, totalRatings: 0 };
      data[id] = {
        averageRating: parseFloat(r.averageRating.toFixed(2)),
        totalRatings: r.totalRatings,
      };
    }
    return res.json({ status: "success", data });
  } catch (err) {
    console.error("getVendorsAverageRatings error:", err);
    return res.status(500).json({ status: "error", message: "Server error" });
  }
};
