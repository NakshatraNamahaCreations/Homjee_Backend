const UserBooking = require("../../models/user/userBookings");
const Quote = require("../../models/measurement/Quote");
const { sendWhatsAppOtp, sendWhatsAppTemplate } = require("../../helpers/finbiteWhatsapp");
const { sendBookingConfirmation } = require("../../helpers/bookingWhatsapp");
const moment = require("moment");
const momentTz = require("moment-timezone");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const dayjs = require("dayjs");
const mongoose = require("mongoose");
const { unlockRelatedQuotesByHiring } = require("../../helpers/quotes");
const notificationSchema = require("../../models/notification/Notification");
const userSchema = require("../../models/user/userAuth");
const VendorRating = require("../../models/vendor/vendorRating");

const vendorAuthSchema = require("../../models/vendor/vendorAuth");
const walletTransaction = require("../../models/vendor/wallet");
const vendorNotification = require("../../models/notification/vendorNotification");
const {
  createRazorpayOrderForBooking,
} = require("../../payments/payment.service");
const Razorpay = require("razorpay");
const { getRazorpayClient } = require("../../payments/razorpay.client");
const { verifyRazorpaySignature } = require("../../payments/razorpay.util");
const {
  computeVendorStatus,
  ACTIVE_PROJECT_STATUSES: VENDOR_ACTIVE_PROJECT_STATUSES,
} = require("../../helpers/vendorStatus");
const {
  validateVendorSlotAvailable,
  consumeHold,
  computeBookingDuration,
} = require("../../services/confirmBooking.service");
const {
  computeBookingCoinPolicy,
} = require("../../helpers/bookingCoinPolicy");
const {
  fanOutLeadToEligibleVendors,
} = require("../../services/leadFanout.service");
const { sendPushToVendors } = require("../../services/pushNotification.service");
const {
  filterEligibleVendors,
  extractPincode,
} = require("../../helpers/vendorEligibility");
const { buildCityMatchRegex } = require("../../helpers/serviceCity");
const { invalidateForDate } = require("../../services/slotCache.service");

// Find vendors who pass the same eligibility pipeline as the slot picker
// (radius/coins/team/KPI) AND are free at the given slot. Used by
// notifyVendorForLead to recommend alternatives when the admin picks a
// vendor whose slot is already booked. Returns lightweight cards
// (no PII beyond name/phone/coins) suitable for an admin panel modal.
async function findFreeAlternativeVendors({
  booking,
  excludeVendorId,
  slotDate,
  slotTime,
  durationMinutes,
}) {
  if (!booking || !slotDate || !slotTime || !durationMinutes) return [];
  const serviceType = booking.serviceType;
  const lat = booking?.address?.location?.coordinates?.[1];
  const lng = booking?.address?.location?.coordinates?.[0];
  const city = booking?.address?.city;
  if (!serviceType || lat == null || lng == null) return [];

  const vendorQuery = {
    "vendor.serviceType":
      serviceType === "deep_cleaning" ? /clean/i : /paint/i,
  };
  if (city) {
    const cityRegex = buildCityMatchRegex(city);
    if (cityRegex) vendorQuery["vendor.city"] = cityRegex;
  }
  const vendors = await vendorAuthSchema.find(vendorQuery).lean();
  if (!vendors.length) return [];

  const { requiredCoins } = await computeBookingCoinPolicy(booking);
  const minTeamMembers =
    serviceType === "deep_cleaning"
      ? (booking.service || []).reduce(
          (m, s) => Math.max(m, Number(s?.teamMembersRequired || 0)),
          1,
        )
      : 1;

  const { eligibleVendors } = await filterEligibleVendors({
    vendors,
    lat,
    lng,
    requiredCoins,
    serviceType,
    minTeamMembers,
    bookingPincode: extractPincode(booking?.address?.streetArea),
    includeDebug: false,
  });

  const free = [];
  for (const v of eligibleVendors) {
    if (String(v._id) === String(excludeVendorId)) continue;
    try {
      await validateVendorSlotAvailable({
        vendorId: String(v._id),
        date: slotDate,
        slotTime,
        durationMinutes,
        serviceType: booking.serviceType,
        excludeBookingId: String(booking._id),
      });
      free.push({
        _id: String(v._id),
        name: v?.vendor?.vendorName || "",
        phone: v?.vendor?.mobileNumber || "",
        coinBalance: Number(v?.coinBalance || 0),
      });
      if (free.length >= 10) break; // cap payload — admin only needs a few
    } catch (_) {
      // Vendor has a conflict at this slot too — skip.
    }
  }
  return free;
}

// Local copy of the batch-loader from vendor controller — kept here so
// gate logic on lead-distribution endpoints doesn't pull in the vendor
// controller (avoids circular requires).
async function loadActiveHiringsForVendor(vendorId) {
  try {
    if (!vendorId) return [];
    return await UserBooking.find({
      "assignedProfessional.professionalId": String(vendorId),
      "bookingDetails.status": {
        $in: Array.from(VENDOR_ACTIVE_PROJECT_STATUSES),
      },
      $or: [
        { "assignedProfessional.hiring.status": "active" },
        { "assignedProfessional.hiring.status": { $exists: false } },
      ],
    })
      .select("assignedProfessional bookingDetails.status")
      .lean();
  } catch (e) {
    console.error("loadActiveHiringsForVendor error:", e);
    return [];
  }
}

// const redirectionUrl = "http://localhost:5173/checkout/payment/";
// Customer booking/payment page. Hardcoded to the final production site so a
// stale USER_PAYMENT env value on the server can't send customers to an old
// domain. Change here if the website domain ever changes.
const redirectionUrl = "https://homjee-website.netlify.app/checkout/payment/";
const vendorRatingURL =
  process.env.VENDOR_RATING ||
  "https://homjee-website.netlify.app/vendor-ratings";

const citiesObj = {
  Bangalore: "Bengaluru",
  Pune: "Pune",
};

const makeShortReceipt = (bookingId, stage) => {
  const bid = String(bookingId || "").slice(-8);
  const st = String(stage || "x").slice(0, 1);
  const ts = Date.now().toString(36);
  return `bk_${bid}_${st}_${ts}`.slice(0, 40);
};

// helper: decide purpose for Razorpay order notes
function getPurpose(serviceType, stage) {
  if (String(serviceType).toLowerCase() === "deep_cleaning") return "dc_final";
  // house_painting
  if (stage === "first") return "hp_first";
  if (stage === "second") return "hp_second";
  return "hp_final";
}

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .trim();

function generateProviderRef() {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, ""); // e.g. "20251120"
  // Generate a random 4-digit number or pull last count from DB for uniqueness
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `OMO${dateStr}${rand}`;
}

function generateBookingId() {
  // Use today's date in YYYYMMDD format
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, ""); // e.g. "20251120"
  // Generate a random 4-digit number or pull last count from DB for uniqueness
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `HJ-${dateStr}-${rand}`;
}

// #1a/#1b — append one refund to the bookingDetails.refunds ledger. When a
// booking already carried a refund total from before the ledger existed, that
// older amount is first logged as a "legacy" entry (dated at cancelApprovedAt
// when known, otherwise null → the dashboard falls back to the booking date),
// so the ledger always sums to bookingDetails.refundAmount.
function pushRefundEntry(d, amount, source, prevTotal = 0, fallbackAt = null) {
  const amt = Number(amount) || 0;
  if (!d || amt <= 0) return;
  if (!Array.isArray(d.refunds)) d.refunds = [];
  const logged = d.refunds.reduce((s, r) => s + Number(r?.amount || 0), 0);
  const missing = Number(prevTotal || 0) - logged;
  if (missing > 0) {
    d.refunds.push({
      amount: missing,
      // Pending points #1 — a FIXED date (cancel date, else booking date),
      // never the latest refund's date, so this row never moves again.
      at: d.cancelApprovedAt || fallbackAt || null,
      source: "legacy",
    });
  }
  d.refunds.push({ amount: amt, at: new Date(), source });
}

function generateOTP() {
  return crypto.randomInt(1000, 10000);
  // return Math.floor(1000 + Math.random() * 10000).toString();
}
const ymdLocal = (d) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
};

function recalculateInstallments(d) {
  const total = d.finalTotal;

  // First: 40%
  if (d.firstPayment?.status === "pending") {
    d.firstPayment.amount = Math.round(total * 0.4);
  }

  // Second: next 40% (total 80%)
  if (d.secondPayment?.status === "pending") {
    const firstAmt = d.firstPayment?.amount || Math.round(total * 0.4);
    d.secondPayment.amount = Math.round(total * 0.8) - firstAmt;
  }

  // Final: remainder
  if (d.finalPayment?.status === "pending") {
    const paidSoFar =
      (d.firstPayment?.status === "paid" ? d.firstPayment.amount : 0) +
      (d.secondPayment?.status === "paid" ? d.secondPayment.amount : 0);
    d.finalPayment.amount = total - paidSoFar;
  }

  // Also update amountYetToPay if needed (for legacy)
  d.amountYetToPay = total - (d.paidAmount || 0);
}

function mapStatusToInvite(status, cancelledByFromClient) {
  switch (status) {
    case "Confirmed":
      return { responseStatus: "accepted" };

    case "Survey Ongoing":
      return { responseStatus: "started" };

    case "Survey Completed":
      return { responseStatus: "survey completed" };

    case "Customer Unreachable":
      return { responseStatus: "unreachable" };

    case "Customer Cancelled": {
      // keep your current enum; or use "vendor_cancelled" if you add it later
      const allowed = ["internal", "external"];
      const cancelledBy = allowed.includes(cancelledByFromClient)
        ? cancelledByFromClient
        : "internal"; // safer default when called from vendor app
      return {
        responseStatus: "customer_cancelled",
        cancelledBy,
        cancelledAt: new Date(),
      };
    }

    case "Declined":
      return { responseStatus: "declined" };

    default:
      return { responseStatus: "pending" };
  }
}

function buildAutoCancelAtUTC_1030IST(yyyyMmDd) {
  const [Y, M, D] = yyyyMmDd.split("-").map(Number);
  return new Date(Date.UTC(Y, M - 1, D, 5, 0, 0)); // 10:30 IST == 05:00 UTC
}

// #16 — pending hiring should expire at 12:00 PM IST the DAY BEFORE the
// booking date (previously it waited until 10:30 AM IST on the booking day).
// 12:00 IST == 06:30 UTC, then step back one day.
function buildHiringExpiryAtUTC(yyyyMmDd) {
  const [Y, M, D] = yyyyMmDd.split("-").map(Number);
  const dt = new Date(Date.UTC(Y, M - 1, D, 6, 30, 0));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt;
}

function computeFinalTotal(details) {
  // If already locked, use it
  if (Number.isFinite(details.finalTotal)) return Number(details.finalTotal);

  // Prefer explicit state
  const state =
    details.priceApprovalState ||
    (details.priceApprovalStatus
      ? "approved"
      : details.hasPriceUpdated
        ? "pending"
        : "approved");

  if (state === "approved" && Number.isFinite(details.newTotal)) {
    return Number(details.newTotal);
  }
  // Rejected or no edit → fall back to original bookingAmount
  return Number(details.bookingAmount || 0);
}

function syncDerivedFields(details, finalTotal) {
  const paid = Number(details.paidAmount || 0);
  details.amountYetToPay = Math.max(0, Number(finalTotal) - paid);

  // Keep legacy field in sync (so existing UI using currentTotalAmount won't break)
  details.currentTotalAmount = Number(finalTotal);
}

// -----------------------------
// works for ALL combinations: cash + online + mixed
// -----------------------------

const isFinalRequested = (d) => {
  const linkFinalActive =
    d?.paymentLink?.isActive === true &&
    String(d?.paymentLink?.installmentStage || "").toLowerCase() === "final";

  const anyFinalMoney =
    Number(d?.finalPayment?.amount || 0) > 0 ||
    Number(d?.finalPayment?.prePayment || 0) > 0;

  const finalMarked = !!d?.finalPayment?.paidAt;

  return linkFinalActive || anyFinalMoney || finalMarked;
};

const ensureMilestoneDefaults = (m = {}) => {
  m.status = m.status || "pending";
  m.amount = Number(m.amount || 0);
  m.requestedAmount = Number(m.requestedAmount || 0);
  m.remaining = Number(m.remaining || 0);
  m.method = m.method || "None";
  m.prePayment = Number(m.prePayment || 0);
  return m;
};

const syncMilestone = (m) => {
  const req = Number(m.requestedAmount || 0);
  const amt = Math.max(0, Number(m.amount || 0));
  const pre = Math.max(0, Number(m.prePayment || 0));

  const effectivePaid = Math.min(req, amt + pre);
  m.remaining = Math.max(0, req - effectivePaid);

  if (req <= 0) m.status = "pending";
  else if (effectivePaid === 0) m.status = "pending";
  else if (m.remaining === 0) m.status = "paid";
  else m.status = "partial";
};

const fixFinalTargetIfStale = (d, syncMilestone) => {
  try {
    if (!d) return;

    // ✅ DO NOTHING until final is requested
    if (!isFinalRequested(d)) return;

    d.firstPayment = d.firstPayment || {};
    d.secondPayment = d.secondPayment || {};
    d.finalPayment = d.finalPayment || {};

    const total = Number(
      d.finalTotal || d.currentTotalAmount || d.bookingAmount || 0,
    );

    const firstReq = Number(d.firstPayment.requestedAmount || 0);
    const secondReq = Number(d.secondPayment.requestedAmount || 0);

    const computedFinalTarget = Math.max(0, total - firstReq - secondReq);

    const finalNotStarted =
      Number(d.finalPayment.amount || 0) === 0 &&
      Number(d.finalPayment.prePayment || 0) === 0;

    if (finalNotStarted && total > 0 && firstReq > 0) {
      const currentFinalReq = Number(d.finalPayment.requestedAmount || 0);

      if (currentFinalReq !== computedFinalTarget) {
        d.finalPayment.requestedAmount = computedFinalTarget;
      }

      syncMilestone(d.finalPayment);
    }
  } catch (e) {
    console.error("fixFinalTargetIfStale error:", e);
  }
};

// helper to check exact paid using amount+prePayment
const isStageExactlyPaid = (m) => {
  const req = Number(m?.requestedAmount || 0);
  const amt = Number(m?.amount || 0);
  const pre = Number(m?.prePayment || 0);
  if (!(req > 0)) return false;
  return Math.min(req, amt + pre) === req;
};

const ensureInstallmentTargets = (d, finalTotal, serviceType) => {
  try {
    if (!d) return;

    // init objects
    d.firstPayment = d.firstPayment || {
      status: "pending",
      amount: 0,
      method: "None",
      requestedAmount: 0,
      remaining: 0,
      prePayment: 0,
    };

    d.secondPayment = d.secondPayment || {
      status: "pending",
      amount: 0,
      method: "None",
      requestedAmount: 0,
      remaining: 0,
      prePayment: 0,
    };

    d.finalPayment = d.finalPayment || {
      status: "pending",
      amount: 0,
      method: "None",
      requestedAmount: 0,
      remaining: 0,
      prePayment: 0,
    };

    d.installmentPlan = d.installmentPlan || {};

    const isDeepCleaning =
      String(serviceType).toLowerCase() === "deep_cleaning";

    if (isDeepCleaning) {
      // Deep cleaning: first + final (keep your logic)
      const firstTarget =
        Number(d.firstPayment.requestedAmount) > 0
          ? Number(d.firstPayment.requestedAmount)
          : Math.round(finalTotal * 0.4);

      const finalTarget = Math.max(0, finalTotal - firstTarget);

      d.installmentPlan.firstTarget = firstTarget;
      d.installmentPlan.secondTarget = 0;
      d.installmentPlan.finalTarget = finalTarget;

      // keep second/final requestedAmount 0 until requested
      if (!(Number(d.secondPayment.requestedAmount) > 0)) {
        d.secondPayment.requestedAmount = 0;
        d.secondPayment.remaining = 0;
      }

      if (
        d.finalPayment.status !== "paid" &&
        !(Number(d.finalPayment.requestedAmount) > 0)
      ) {
        d.finalPayment.requestedAmount = 0;
        d.finalPayment.remaining = 0;
      }
    } else {
      // ✅ House painting: 40% / 40% / 20%
      const firstTarget =
        Number(d.firstPayment.requestedAmount) > 0
          ? Number(d.firstPayment.requestedAmount)
          : Math.round(finalTotal * 0.4);

      const secondTarget =
        Number(d.secondPayment.requestedAmount) > 0
          ? Number(d.secondPayment.requestedAmount)
          : Math.round(finalTotal * 0.4);

      const finalTarget = Math.max(0, finalTotal - firstTarget - secondTarget);

      d.installmentPlan.firstTarget = firstTarget;
      d.installmentPlan.secondTarget = secondTarget;
      d.installmentPlan.finalTarget = finalTarget;

      // keep second/final requestedAmount 0 until requested
      if (
        d.secondPayment.status !== "paid" &&
        !(Number(d.secondPayment.requestedAmount) > 0)
      ) {
        d.secondPayment.requestedAmount = 0;
        d.secondPayment.remaining = 0;
      }

      if (
        d.finalPayment.status !== "paid" &&
        !(Number(d.finalPayment.requestedAmount) > 0)
      ) {
        d.finalPayment.requestedAmount = 0;
        d.finalPayment.remaining = 0;
      }
    }
  } catch (e) {
    console.error("ensureInstallmentTargets error:", e);
  }
};

const activateInstallmentStage = (d, stage) => {
  try {
    if (!d || !stage) return;
    d.installmentPlan = d.installmentPlan || {};

    const s = String(stage).toLowerCase();

    const setTarget = (obj, planTarget) => {
      const alreadyRequested = Number(obj?.requestedAmount || 0);
      const target =
        alreadyRequested > 0
          ? alreadyRequested
          : Math.max(0, Number(planTarget || 0));

      const paid =
        Math.max(0, Number(obj.amount || 0)) +
        Math.max(0, Number(obj.prePayment || 0));

      obj.requestedAmount = target;
      obj.remaining = Math.max(0, target - paid);

      if (target <= 0) obj.status = "pending";
      else if (obj.remaining === 0) obj.status = "paid";
      else if (paid > 0) obj.status = "partial";
      else obj.status = "pending";
    };

    if (s === "first") setTarget(d.firstPayment, d.installmentPlan.firstTarget);
    if (s === "second")
      setTarget(d.secondPayment, d.installmentPlan.secondTarget);
    if (s === "final") setTarget(d.finalPayment, d.installmentPlan.finalTarget);
  } catch (e) {
    console.error("activateInstallmentStage error:", e);
  }
};
const isAssignedToVendor = (booking) => {
  try {
    // ✅ adjust if your assignment is stored elsewhere
    return !!booking.assignedProfessional?.professionalId;
  } catch (e) {
    console.log(e);
    return false;
  }
};

const storeVendorPaymentNotification = async ({
  vendorId,
  booking,
  stage,
  amount,
  method,
  providerRef,
}) => {
  try {
    const paidAt = new Date();
    // #8b: format in IST (UTC+5:30) — the server runs in UTC, which made the
    // vendor-app payment time display ~5.5h off.
    const paidDate = moment(paidAt).utcOffset(330).format("DD/MM/YYYY");
    const paidTime = moment(paidAt).utcOffset(330).format("hh:mm:ss A");

    const customerName = booking?.customer?.name || "-";

    const bookingUniqueId = booking?.bookingDetails?.booking_id || "-";

    const msg = `₹${Number(amount).toLocaleString()} paid by customer ${customerName} via ${String(
      method,
    )}`;

    await vendorNotification.create({
      vendorId: String(vendorId),
      notificationType: "PAYMENT",
      thumbnailTitle: "Payment Received",
      message: msg,
      status: "unread",
      metaData: {
        customerName,
        bookingId: bookingUniqueId,
        leadId: String(booking?._id || ""), // as you want
        paymentDate: paidAt.toISOString(),
        paidDate,
        paidTime,
        paymentType: String(stage), // first/second/final
        amount: Number(amount),
        method: String(method), //upi or cash
        providerRef: providerRef || null, // ✅ cash will be null
        formattedPaymentDate: `${paidDate} ${paidTime}`,
      },
    });

    // #12: also deliver a PUSH notification (like the new-lead alert), so the
    // vendor is alerted immediately instead of only seeing it in-app. The push
    // taps onto a non-urgent channel. Best-effort & non-blocking: the push
    // service no-ops if Firebase isn't configured, so this never breaks the
    // payment flow.
    try {
      await sendPushToVendors([String(vendorId)], {
        title: "Payment Received 💰",
        body: msg,
        channelId: "payment-alerts-v2",
        data: {
          type: "PAYMENT",
          bookingId: String(bookingUniqueId),
          leadId: String(booking?._id || ""),
          amount: Number(amount),
        },
      });
    } catch (e) {
      console.log("vendor payment push error (non-blocking):", e?.message || e);
    }
  } catch (e) {
    console.log("vendor payment notification create error:", e?.message || e);
  }
};

const resyncMilestonesFromLedger = (
  d,
  paymentMethodForThisTxn,
  serviceType = "house_painting",
) => {
  const firstReq = Number(d.firstPayment.requestedAmount || 0);
  const secondReq = isDeepCleaning(serviceType)
    ? 0
    : Number(d.secondPayment.requestedAmount || 0);
  const finalReq = Number(d.finalPayment.requestedAmount || 0);

  // prePayment is already part of booking.paidAmount; subtract so it won't inflate amount buckets
  const prePay = Math.max(0, Number(d.finalPayment.prePayment || 0));
  let remainingPaid = Math.max(0, Number(d.paidAmount || 0) - prePay);

  const prevFirstStatus = d.firstPayment.status;
  const prevSecondStatus = d.secondPayment.status;
  const prevFinalStatus = d.finalPayment.status;

  // Allocate sequentially
  const firstPaid = Math.min(firstReq, remainingPaid);
  remainingPaid -= firstPaid;

  let secondPaid = 0;
  if (!isDeepCleaning(serviceType)) {
    secondPaid = Math.min(secondReq, remainingPaid);
    remainingPaid -= secondPaid;
  }

  const finalPaid = Math.min(finalReq, remainingPaid);

  d.firstPayment.amount = firstPaid;
  if (!isDeepCleaning(serviceType)) d.secondPayment.amount = secondPaid;
  d.finalPayment.amount = finalPaid;

  syncMilestone(d.firstPayment);
  syncMilestone(d.secondPayment);
  syncMilestone(d.finalPayment);

  // ✅ Keep your stale fix; but for deep cleaning, secondReq = 0 naturally
  fixFinalTargetIfStale(d, syncMilestone);

  const now = new Date();

  if (prevFirstStatus !== "paid" && d.firstPayment.status === "paid") {
    d.firstPayment.paidAt = d.firstPayment.paidAt || now;
    if (!d.firstPayment.method || d.firstPayment.method === "None") {
      d.firstPayment.method = paymentMethodForThisTxn;
    }
  }

  if (!isDeepCleaning(serviceType)) {
    if (prevSecondStatus !== "paid" && d.secondPayment.status === "paid") {
      d.secondPayment.paidAt = d.secondPayment.paidAt || now;
      if (!d.secondPayment.method || d.secondPayment.method === "None") {
        d.secondPayment.method = paymentMethodForThisTxn;
      }
    }
  }

  if (prevFinalStatus !== "paid" && d.finalPayment.status === "paid") {
    d.finalPayment.paidAt = d.finalPayment.paidAt || now;
    if (!d.finalPayment.method || d.finalPayment.method === "None") {
      d.finalPayment.method = paymentMethodForThisTxn;
    }
  }

  return { prevFinalStatus };
};

const settlePrePaymentIntoAmountIfPaid = (m) => {
  if (!m) return;

  const req = Number(m.requestedAmount || 0);
  if (!(req > 0)) return;

  const amt = Math.max(0, Number(m.amount || 0));
  const pre = Math.max(0, Number(m.prePayment || 0));

  // only settle when fully covered
  if (Math.min(req, amt + pre) !== req) return;

  // ✅ lock canonical representation
  m.amount = req; // store full target as amount
  m.prePayment = 0; // prevent double counting later
  m.remaining = 0;
  m.status = "paid";
};

const finalizeIfFullyPaid = ({ booking, bookingId, finalTotal }) => {
  try {
    const d = booking.bookingDetails || (booking.bookingDetails = {});
    const total = Number(finalTotal || d.finalTotal || 0);
    const paid = Number(d.paidAmount || 0);

    if (!(total > 0)) return false;

    const fullyPaid = paid >= total || Number(d.amountYetToPay || 0) === 0;
    if (!fullyPaid) return false;

    // ✅ Always correct paymentStatus when fully paid
    d.paymentStatus = "Paid";
    d.amountYetToPay = 0;

    // ✅ Ensure finalPayment is consistent
    d.finalPayment = d.finalPayment || {};
    if (d.finalPayment.status !== "paid") d.finalPayment.status = "paid";
    if (!d.finalPayment.paidAt) d.finalPayment.paidAt = new Date();
    if (!d.finalPayment.method || d.finalPayment.method === "None") {
      if (d.paymentMethod) d.finalPayment.method = d.paymentMethod;
    }

    // ✅ THE KEY FIX: merge prePayment into amount once fully paid
    try {
      settlePrePaymentIntoAmountIfPaid(d.finalPayment);
    } catch (e) {
      console.error("finalize settle error:", e);
    }

    // ✅ Move job status if waiting
    // if (String(d.status) === "Waiting for final payment") {
    if (
      ["Waiting for final payment", "Project Ongoing", "Job Ongoing"].includes(
        String(d.status),
      )
    ) {
      d.status = "Project Completed";
      const now = new Date();

      if (booking.assignedProfessional) {
        booking.assignedProfessional.completedDate = now;
        booking.assignedProfessional.completedTime = moment().format("LT");
      }
      d.jobEndedAt = d.jobEndedAt || now;
    }

    // ✅ Vendor rating URL (safe, idempotent)
    const customerId = booking.customer?.customerId;
    const vendorId = booking.assignedProfessional?.professionalId;
    const vendorName = booking.assignedProfessional?.name;
    const vendorPhoto = booking.assignedProfessional?.profile;

    if (vendorId && customerId && bookingId) {
      booking.vendorRatingUrl =
        booking.vendorRatingUrl ||
        `${vendorRatingURL}?vendorId=${vendorId}&bookingId=${bookingId}&customerId=${customerId}&vendorName=${vendorName}&vendorPhoto=${vendorPhoto}`;
    }

    // Maintain hiring info
    if (booking.assignedProfessional?.hiring) {
      booking.assignedProfessional.hiring.status = "active";
      if (!booking.assignedProfessional.hiring.hiredDate) {
        booking.assignedProfessional.hiring.hiredDate = new Date();
        booking.assignedProfessional.hiring.hiredTime = moment().format("LT");
      }
    }

    return true;
  } catch (e) {
    console.error("finalizeIfFullyPaid error:", e);
    return false;
  }
};

const getServiceTypeFromBooking = (booking) =>
  String(booking?.serviceType || "").toLowerCase();

const isDeepCleaning = (serviceType) => serviceType === "deep_cleaning";

const normalizeStage = (rawStage, serviceType, d) => {
  const s = String(rawStage || "").toLowerCase();

  if (isDeepCleaning(serviceType)) {
    // deep cleaning supports only: first, final
    if (s === "first" || s === "final") return s;
    // derive safely if missing/wrong
    return d?.firstPayment?.status === "paid" ? "final" : "first";
  }

  // house painting: first, second, final
  if (["first", "second", "final"].includes(s)) return s;

  // derive safely if missing
  if (d?.secondPayment?.status === "paid") return "final";
  if (d?.firstPayment?.status === "paid") return "second";
  return "first";
};

// .........................................
function detectServiceType(formName, services) {
  const formLower = (formName || "").toLowerCase();
  const serviceCategories = services.map((s) =>
    (s.category || "").toLowerCase(),
  );

  if (
    formLower.includes("Deep Cleaning") ||
    serviceCategories.some((cat) => cat.includes("cleaning"))
  ) {
    return "deep_cleaning";
  }
  if (
    formLower.includes("House Painting") ||
    serviceCategories.some((cat) => cat.includes("painting"))
  ) {
    return "house_painting";
  }
  if (
    formLower.includes("Home Interior") ||
    serviceCategories.some((cat) => cat.includes("Interior"))
  ) {
    return "home_interior";
  }
  if (
    formLower.includes("Packers & Movers") ||
    serviceCategories.some((cat) => cat.includes("packers"))
  ) {
    return "packers_&_movers";
  }
  // Default to deep_cleaning if unsure, or throw error
  return "deep_cleaning"; // or "other" if you prefer
}

const CANCELLED_STATUSES = Object.freeze([
  "Customer Cancelled",
  "Admin Cancelled",
  "Cancelled",
]);

// ..........................API's.......................................
// BOOKED FROM THE WEBSITE

// Create a lightweight enquiry/lead as soon as the customer's phone is OTP-verified.
// Captures the lead even if the customer drops off before reaching checkout.
// The returned bookingId is carried in sessionStorage by the website and enriched
// (address → slot → checkout) via updateEnquiry. Payment verify flips isEnquiry=false.
exports.createEnquiryLead = async (req, res) => {
  try {
    const { customer, serviceType, formName } = req.body;

    if (!customer?.phone) {
      return res.status(400).json({ message: "customer.phone is required" });
    }

    const SERVICE_TYPE_LABEL = {
      deep_cleaning: "Deep Cleaning",
      house_painting: "House Painting",
      "packers_&_movers": "Packers & Movers",
      home_interior: "Home Interior",
      // Home page "Get a call back" form: captures name + phone only, no
      // service chosen. Stored as a normal enquiry with category
      // "Not Specified" so admin can follow up and set the real category.
      not_specified: "Not Specified",
    };
    if (!serviceType || !SERVICE_TYPE_LABEL[serviceType]) {
      return res.status(400).json({
        message: `serviceType is required and must be one of: ${Object.keys(
          SERVICE_TYPE_LABEL,
        ).join(", ")}`,
      });
    }
    const categoryLabel = SERVICE_TYPE_LABEL[serviceType];

    // Ensure user exists (mirror createBooking behaviour)
    let user = await userSchema.findOne({ mobileNumber: customer.phone });
    if (!user) {
      user = await userSchema.create({
        mobileNumber: customer.phone,
        userName: customer.name || "",
      });
    }

    // Returning-customer guard: if an active enquiry for the same phone +
    // service already exists (not yet paid, not dismissed, not in any
    // cancelled/completed terminal state), reuse it. Admin asked us to
    // stop spawning a fresh enquiry every time the same customer hits the
    // OTP flow for the same category — duplicates clutter the New
    // Enquiries list and split the lead history.
    const TERMINAL_STATUSES = [
      "Cancelled",
      "Customer Cancelled",
      "Admin Cancelled",
      "Cancelled Rescheduled",
      "Project Completed",
      "Job Completed",
      "Completed",
    ];
    const existing = await UserBooking.findOne({
      "customer.phone": customer.phone,
      serviceType,
      isEnquiry: true,
      $and: [
        {
          $or: [
            { isDismmised: { $exists: false } },
            { isDismmised: false },
            { isDismmised: null },
          ],
        },
      ],
      "bookingDetails.status": { $nin: TERMINAL_STATUSES },
    })
      .sort({ createdDate: -1 })
      .lean();

    if (existing?._id) {
      // Refresh the user name on the existing enquiry if the caller
      // supplied a newer/non-empty one. Everything else (address, slot,
      // services) stays as-is so we don't blow away in-progress edits.
      const patch = {};
      const newName = (customer.name || "").trim();
      if (newName && newName !== existing?.customer?.name) {
        patch["customer.name"] = newName;
      }
      // Pending points #10b — the customer came back, so restart the enquiry
      // follow-ups from now. Without this a reused enquiry kept its old
      // createdDate, was already past every follow-up window, and the
      // customer never got the follow-up messages. Only once the earlier
      // round is over (48 h, the last window), so a quick re-visit doesn't
      // re-send the 5-minute message.
      const lastAnchor = new Date(
        existing.enquiryRefreshedAt || existing.createdDate || 0,
      ).getTime();
      if (Date.now() - lastAnchor > 48 * 60 * 60 * 1000) {
        patch.enquiryRefreshedAt = new Date();
        const fu = { ...(existing.waFollowups || {}) };
        [
          "enquiryFollowup1",
          "enquiryFollowup2",
          "enquiryFollowup3",
          "dcEnquiryFollowup1",
          "dcEnquiryFollowup2",
          "dcEnquiryFollowup3",
        ].forEach((k) => delete fu[k]);
        patch.waFollowups = fu;
      }
      if (Object.keys(patch).length) {
        await UserBooking.updateOne({ _id: existing._id }, { $set: patch });
      }
      return res.status(200).json({
        success: true,
        message: "Existing enquiry reused — no duplicate created",
        bookingId: existing._id,
        serviceType,
        reused: true,
      });
    }

    const booking = new UserBooking({
      customer: {
        customerId: customer.customerId || String(user._id),
        name: customer.name || user.userName || "",
        phone: customer.phone,
      },
      // Seed a single placeholder service so admin enquiry lists (which render
      // service[].category / serviceName) show the lead's interest immediately.
      // Finalize-time (updateEnquiry with finalize:true) overwrites this array
      // with the real cart from checkout.
      service: [
        {
          category: categoryLabel,
          serviceName: categoryLabel,
          price: 0,
          quantity: 1,
          teamMembersRequired: 0,
          duration: 0,
          coinDeduction: 0,
        },
      ],
      serviceType,
      bookingDetails: {
        booking_id: generateBookingId(),
        bookingDate: new Date(),
        // Save the time in IST (server runs in UTC on Render, so a plain
        // moment().format gave a time ~5.5h off).
        bookingTime: moment().utcOffset(330).format("LT"),
        status: "Pending",
        paymentStatus: "Unpaid",
        originalTotalAmount: 0,
        finalTotal: 0,
        paidAmount: 0,
        amountYetToPay: 0,
        paymentMethod: "None",
        paymentLink: { isActive: false },
        otp: generateOTP(),
      },
      address: {
        houseFlatNumber: "",
        streetArea: "",
        landMark: "",
        city: "",
        location: { type: "Point", coordinates: [0, 0] },
      },
      selectedSlot: { slotDate: "", slotTime: "" },
      isEnquiry: true,
      formName: formName || "Website OTP Lead",
      createdDate: new Date(),
    });

    await booking.save();

    // Fire-and-forget admin notification; don't fail the request if it errors.
    // Distinct notificationType so the admin panel routes the click to
    // /enquiry-details/:id instead of /lead-details/:id.
    try {
      await notificationSchema.create({
        bookingId: booking._id,
        notificationType: "NEW_ENQUIRY_CREATED",
        thumbnailTitle: "New Enquiry",
        notifyTo: "admin",
        message: `New ${serviceType.replace(/_/g, " ")} enquiry from ${customer.name || "customer"} (${customer.phone})`,
        status: "unread",
        created_at: new Date(),
      });
    } catch (e) {
      // swallow
    }

    return res.status(201).json({
      success: true,
      message: "Enquiry lead created",
      bookingId: booking._id,
      serviceType,
    });
  } catch (error) {
    console.error("Error creating enquiry lead:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
};

exports.createBooking = async (req, res) => {
  try {
    const {
      customer,
      service,
      bookingDetails,
      assignedProfessional,
      address,
      selectedSlot,
      isEnquiry,
      formName,
    } = req.body;

    // ------------------------------
    // Basic validations
    // ------------------------------
    if (!customer?.phone) {
      return res.status(400).json({ message: "customer.phone is required" });
    }

    if (!customer?.name) {
      return res.status(400).json({ message: "customer.name is required" });
    }

    if (!service || !Array.isArray(service) || service.length === 0) {
      return res.status(400).json({ message: "Service list cannot be empty." });
    }

    // ------------------------------
    // Address coords validation
    // ------------------------------
    let coords = [0, 0];
    if (
      address?.location?.coordinates &&
      Array.isArray(address.location.coordinates) &&
      address.location.coordinates.length === 2 &&
      typeof address.location.coordinates[0] === "number" &&
      typeof address.location.coordinates[1] === "number"
    ) {
      coords = address.location.coordinates;
    } else {
      return res
        .status(400)
        .json({ message: "Invalid or missing address coordinates." });
    }

    // ------------------------------
    // Ensure user exists (create if not)
    // ------------------------------
    let checkUserIsExistOrNot = await userSchema.findOne({
      mobileNumber: customer.phone,
    });

    if (!checkUserIsExistOrNot) {
      checkUserIsExistOrNot = new userSchema({
        userName: customer.name,
        mobileNumber: customer.phone,
        savedAddress: {
          uniqueCode: `ADDR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          address: address?.streetArea || "",
          houseNumber: address?.houseFlatNumber || "",
          landmark: address?.landMark || "",
          latitude: coords[1],
          longitude: coords[0],
          city: address?.city || "",
        },
      });
      await checkUserIsExistOrNot.save();
    }

    // ------------------------------
    // Detect service type
    // ------------------------------
    const serviceType = detectServiceType(formName, service);

    // ------------------------------
    // Compute amounts + milestones (IMPORTANT: do not mark paid here)
    // ------------------------------
    let bookingAmount = 0; // initial online pay amount (dc_first 20% or site_visit)
    let originalTotalAmount = 0;
    let paidAmount = 0;
    let amountYetToPay = 0;
    let siteVisitCharges = 0;

    let firstPayment = {};
    let secondPayment = {};
    let finalPayment = {};

    if (serviceType === "deep_cleaning") {
      originalTotalAmount = service.reduce(
        (sum, itm) => sum + Number(itm.price) * (Number(itm.quantity) || 1),
        0,
      );

      bookingAmount = Math.round(originalTotalAmount * 0.2); // 20% first installment

      // ✅ until payment verify -> paid is 0
      paidAmount = 0;
      amountYetToPay = originalTotalAmount;

      firstPayment = {
        status: "pending",
        amount: 0,
        paidAt: null,
        method: "None",
        requestedAmount: bookingAmount,
        remaining: bookingAmount,
        prePayment: 0,
      };

      finalPayment = {
        status: "pending",
        amount: 0,
        paidAt: null,
        method: "None",
        requestedAmount: 0,
        remaining: 0,
        prePayment: 0,
      };
    } else if (serviceType === "house_painting") {
      // siteVisitCharges might be zero in admin panel
      siteVisitCharges = Number(bookingDetails?.siteVisitCharges || 0);

      // ✅ online amount = siteVisitCharges (if > 0)
      bookingAmount = 0; // keep 0 as per your earlier rule for website/admin differences
      originalTotalAmount = 0;
      paidAmount = 0;
      amountYetToPay = 0;

      firstPayment = { status: "pending", amount: 0 };
      secondPayment = { status: "pending", amount: 0 };
      finalPayment = { status: "pending", amount: 0 };
    } else {
      // other service types (if any) - keep safe defaults
      originalTotalAmount = service.reduce(
        (sum, itm) => sum + Number(itm.price) * (Number(itm.quantity) || 1),
        0,
      );
      bookingAmount = 0;
      paidAmount = 0;
      amountYetToPay = originalTotalAmount;
      firstPayment = { status: "pending", amount: 0 };
      finalPayment = { status: "pending", amount: 0 };
    }

    // ------------------------------
    // Decide if online payment needed (purpose)
    // ------------------------------
    let purpose = null;

    if (serviceType === "deep_cleaning") {
      // always collect first installment online (as per your flow)
      purpose = "dc_first";
    } else if (serviceType === "house_painting") {
      // collect site visit only if > 0
      const sv = Number(siteVisitCharges || 0);
      if (sv > 0) purpose = "site_visit";
    }

    const willPayOnline = Boolean(purpose);

    // ✅ key rule: if online payment needed -> store as enquiry until verify success.
    // House-painting leads with NO online payment (free site visit) are REAL
    // leads, not enquiries — the website's checkEnquiry() wrongly marks them
    // isEnquiry:true, which made the fanout skip them so vendors were only
    // notified when admin opened the lead. Force them to non-enquiry so the
    // fanout (and push) fires immediately on creation.
    const finalIsEnquiry = willPayOnline
      ? true
      : serviceType === "house_painting"
        ? false
        : Boolean(isEnquiry);

    // ------------------------------
    // Build bookingDetails config
    // ------------------------------
    const bookingDetailsConfig = {
      booking_id: generateBookingId(),
      bookingDate: bookingDetails?.bookingDate
        ? new Date(bookingDetails.bookingDate)
        : new Date(),
      bookingTime: bookingDetails?.bookingTime || "10:30 AM",

      status: "Pending",

      bookingAmount,
      originalTotalAmount,
      finalTotal: originalTotalAmount,

      paidAmount,
      amountYetToPay,

      paymentMethod: bookingDetails?.paymentMethod || "Cash",

      // ✅ since we did not verify payment yet:
      paymentStatus: "Unpaid",

      otp: generateOTP(),

      siteVisitCharges,

      paymentLink: {
        isActive: false,
      },

      firstPayment,
      finalPayment,

      ...(serviceType === "house_painting" ? { secondPayment } : {}),
    };

    // ✅ IMPORTANT: do NOT push payments[] now
    const payments = [];

    // Slot-conflict guard: only when a specific vendor is being assigned
    // up-front. Most website flows leave assignedProfessional empty (vendor
    // is picked later via invitedVendors → respondConfirmJobVendorLine,
    // which has its own guard). This catches admin-direct-assign flows.
    if (assignedProfessional?.professionalId && selectedSlot?.slotDate && selectedSlot?.slotTime) {
      const dur = computeBookingDuration({
        serviceType,
        service: service.map((s) => ({ duration: Number(s.duration) || 0 })),
      });
      if (dur) {
        try {
          await validateVendorSlotAvailable({
            vendorId: assignedProfessional.professionalId,
            date: selectedSlot.slotDate,
            slotTime: selectedSlot.slotTime,
            durationMinutes: dur,
            serviceType,
          });
        } catch (e) {
          return res.status(e.status || 409).json({
            success: false,
            message: e.message || "Slot conflict",
          });
        }
      }
    }

    // ------------------------------
    // Create booking
    // ------------------------------
    const booking = new UserBooking({
      customer: {
        customerId: customer?.customerId,
        name: customer?.name,
        phone: customer?.phone,
      },

      service: service.map((s) => ({
        category: s.category,
        subCategory: s.subCategory,
        serviceName: s.serviceName,
        price: Number(s.price),
        quantity: Number(s.quantity) || 1,
        teamMembersRequired: Number(s.teamMembersRequired) || 0,
        duration: Number(s.duration) || 0,
        coinDeduction: Number(s.coinsForVendor) || 0,
        packageId: s.packageId || undefined,
      })),

      serviceType,

      bookingDetails: bookingDetailsConfig,

      assignedProfessional: assignedProfessional
        ? {
            professionalId: assignedProfessional.professionalId,
            name: assignedProfessional.name,
            phone: assignedProfessional.phone,
          }
        : undefined,

      address: {
        houseFlatNumber: address?.houseFlatNumber || "",
        streetArea: address?.streetArea || "",
        landMark: address?.landMark || "",
        city: address?.city || "",
        location: {
          type: "Point",
          coordinates: coords,
        },
      },

      selectedSlot: {
        slotDate: selectedSlot?.slotDate || moment().format("YYYY-MM-DD"),
        slotTime: selectedSlot?.slotTime || "10:00 AM",
      },

      payments,

      isEnquiry: finalIsEnquiry,

      formName: formName || "Unknown",

      createdDate: new Date(),
    });

    await booking.save();

    // ------------------------------
    // Create Razorpay order (if needed)
    // ------------------------------
    let razorpayOrder = null;

    if (purpose) {
      razorpayOrder = await createRazorpayOrderForBooking({
        bookingId: booking._id,
        purpose,
      });

      const pay_type = "auto-pay";
      const paymentLinkUrl = `${redirectionUrl}${booking._id}/${Date.now()}/${pay_type}`;

      // ✅ store payment link + razorpay order info
      await UserBooking.findByIdAndUpdate(
        booking._id,
        {
          $set: {
            "bookingDetails.paymentLink": {
              url: paymentLinkUrl,
              isActive: true, // ✅ active until payment or expiry
              providerRef: generateProviderRef(),
              installmentStage: purpose === "dc_first" ? "first" : "site_visit",
              razorpayOrderId: razorpayOrder?.orderId,
              amount: razorpayOrder?.amount,
              currency: razorpayOrder?.currency || "INR",
              purpose,
            },
          },
        },
        { new: true },
      );
    }

    // #11 — admin is NOT notified when a lead is created; only enquiries
    // generate an admin notification (see createEnquiryLead). No
    // NEW_LEAD_CREATED notification is emitted here.

    // ------------------------------
    // Respond
    // ------------------------------
    const updatedBooking = await UserBooking.findById(booking._id).lean();

    // #4/#10 booking confirmation — send ONLY when the booking is already a
    // real lead (isEnquiry === false). House Painting site-visit leads take no
    // online payment, so they are isEnquiry:false here and DO get it. Bookings
    // that still pay online (Deep Cleaning, HP with site-visit charges) stay
    // isEnquiry:true and must NOT get a "Booking Confirmation" before paying —
    // their confirmation fires from payment.service after the payment succeeds
    // (WhatsApp bug #10). (Payment-milestone messages are separate.)
    if (updatedBooking?.isEnquiry === false) {
      await sendBookingConfirmation(updatedBooking);
    }

    // Fan out to eligible vendors only once the booking is a real lead
    // (isEnquiry === false). For the online-payment path, the fan-out fires
    // from payment.service after isEnquiry flips.
    if (updatedBooking && updatedBooking.isEnquiry === false) {
      // AWAIT the fan-out (don't fire-and-forget): otherwise, once the HTTP
      // response is sent, Render can kill the pending async work, so the lead
      // is created but vendors are never invited/pushed — which is why some
      // leads notified vendors and some didn't. Wrapped so a fan-out failure
      // can never fail the booking itself.
      try {
        await fanOutLeadToEligibleVendors(updatedBooking);
      } catch (err) {
        console.error("[createBooking] fanout failed:", err?.message);
      }

      // Bust the slot cache so the next customer's slot query reflects
      // this commitment (Issue #2 — without this, the 60s cache lets two
      // customers both see the same slot as available).
      const sDate = updatedBooking?.selectedSlot?.slotDate;
      if (sDate) {
        invalidateForDate(sDate).catch((err) =>
          console.error("[createBooking] cache invalidate failed:", err?.message),
        );
      }
    }

    return res.status(201).json({
      message: willPayOnline
        ? "Booking created as enquiry. Complete payment to confirm."
        : "Booking created successfully",
      bookingId: booking._id,
      serviceType,
      booking: updatedBooking,
      razorpayOrder,
    });
  } catch (error) {
    console.error("Error creating booking:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
};

exports.createBooking1 = async (req, res) => {
  try {
    const {
      customer,
      service,
      bookingDetails,
      assignedProfessional,
      address,
      selectedSlot,
      isEnquiry,
      formName,
    } = req.body;

    let checkUserIsExistOrNot = await userSchema.findOne({
      mobileNumber: customer.phone,
    });
    if (!checkUserIsExistOrNot) {
      checkUserIsExistOrNot = new userSchema({
        userName: customer.name,
        mobileNumber: customer.phone,
        savedAddress: {
          uniqueCode: `ADDR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          address: address.streetArea,
          houseNumber: address.houseFlatNumber,
          landmark: address.landMark,
          latitude: address.location.coordinates[1],
          longitude: address.location.coordinates[0],
          city: address.city,
        },
      });
      await checkUserIsExistOrNot.save();
    }
    // Validation
    if (!service || !Array.isArray(service) || service.length === 0) {
      return res.status(400).json({ message: "Service list cannot be empty." });
    }

    // Address coords validation
    let coords = [0, 0];
    if (
      address?.location?.coordinates &&
      Array.isArray(address.location.coordinates) &&
      address.location.coordinates.length === 2 &&
      typeof address.location.coordinates[0] === "number" &&
      typeof address.location.coordinates[1] === "number"
    ) {
      coords = address.location.coordinates;
    } else {
      return res
        .status(400)
        .json({ message: "Invalid or missing address coordinates." });
    }

    // Service type detection
    const serviceType = detectServiceType(formName, service);

    // Deep Cleaning: Amounts calculated from cart and packages
    let bookingAmount = 0,
      originalTotalAmount = 0,
      paidAmount = 0,
      amountYetToPay = 0,
      siteVisitCharges = 0;
    let firstPayment = {},
      finalPayment = {},
      secondPayment = {};

    if (serviceType === "deep_cleaning") {
      // Find package booking amounts by cart item name
      // const result = service.map((cartItem) => {
      //   const pkg = packageMaster.find((p) => p.name === cartItem.serviceName);
      //   return pkg ? pkg.bookingAmount : 0;
      // });
      // const result = service.reduce((acc, val) => acc + val.price * (val.quantity || 1), 0)

      // bookingAmount = result.reduce((sum, amt) => sum + Number(amt || 0), 0);
      originalTotalAmount = service.reduce(
        (sum, itm) => sum + Number(itm.price) * (itm.quantity || 1),
        0,
      );
      bookingAmount = Math.round(originalTotalAmount * 0.2); //originalTotalAmount    // 20%
      // bookingAmount = Math.round(originalTotalAmount * 0.2); //originalTotalAmount    // 20%

      paidAmount = bookingAmount; // Math.round(originalTotalAmount * 0.2); // Or assign from bookingDetails if user paid already
      amountYetToPay = originalTotalAmount - paidAmount;

      firstPayment = {
        status: paidAmount > 0 ? "paid" : "pending",
        amount: paidAmount,
        paidAt: paidAmount > 0 ? new Date() : null,
        method: "UPI",
        requestedAmount: paidAmount || bookingAmount,
        remaining: 0, //paidAmount || bookingAmount,
        prePayment: 0,
      };
      finalPayment = {
        status: "pending",
        amount: 0,
        // amount: Math.max(0, originalTotalAmount - paidAmount),
      };
    }

    if (serviceType === "house_painting") {
      siteVisitCharges = Number(bookingDetails?.siteVisitCharges || 0);
      bookingAmount = 0; //siteVisitCharges; [change incase need. siteVisitCharges is website and 0 for admin panel]
      paidAmount = siteVisitCharges;
      originalTotalAmount = 0;
      amountYetToPay = 0;

      firstPayment = { status: "pending", amount: 0 };
      secondPayment = { status: "pending", amount: 0 };
      finalPayment = { status: "pending", amount: 0 };
    }

    const bookingDetailsConfig = {
      booking_id: generateBookingId(),
      bookingDate: bookingDetails?.bookingDate
        ? new Date(bookingDetails.bookingDate)
        : new Date(),
      bookingTime: bookingDetails?.bookingTime || "10:30 AM",
      status: "Pending",
      bookingAmount,
      originalTotalAmount,
      finalTotal: originalTotalAmount,
      paidAmount,
      amountYetToPay,
      paymentMethod: bookingDetails?.paymentMethod || "Cash",
      paymentStatus: paidAmount > 0 ? "Partial Payment" : "Unpaid",
      otp: generateOTP(),
      siteVisitCharges,
      paymentLink: {
        isActive: false,
      },
      firstPayment,
      finalPayment,
      // add secondPayment only for house painting
      ...(serviceType === "house_painting" ? { secondPayment } : {}),
    };

    // Track payment line-item for all service

    const payments = [
      {
        at: new Date(),
        method: bookingDetailsConfig.paymentMethod, // "UPI" / "Cash" etc
        amount:
          serviceType === "house_painting" ? siteVisitCharges : paidAmount,
        providerRef: generateProviderRef(),
        ...(serviceType === "house_painting" ? { purpose: "site_visit" } : {}),

        ...(serviceType === "deep_cleaning" ? { installment: "first" } : {}), // ✅ only deep_cleaning
      },
    ];

    // const payments = [
    //   {
    //     at: new Date(),
    //     method: bookingDetailsConfig.paymentMethod,
    //     amount:
    //       serviceType === "house_painting" ? siteVisitCharges : paidAmount,
    //     providerRef: generateProviderRef(),
    //   },
    // ];
    // untrack of hp site amt
    // const payments =
    //   serviceType === "house_painting"
    //     ? []
    //     : [
    //       {
    //         at: new Date(),
    //         method: bookingDetailsConfig.paymentMethod,
    //         amount: paidAmount,
    //         providerRef: generateProviderRef(),
    //       },
    //     ];

    // 📦 Create booking

    const booking = new UserBooking({
      customer: {
        customerId: customer?.customerId,
        name: customer?.name,
        phone: customer?.phone,
      },
      service: service.map((s) => ({
        category: s.category,
        subCategory: s.subCategory,
        serviceName: s.serviceName,
        price: Number(s.price),
        quantity: Number(s.quantity) || 1,
        teamMembersRequired: Number(s.teamMembersRequired) || 0,
        duration: Number(s.duration) || 0,
        coinDeduction: Number(s.coinsForVendor) || 0,
      })),
      serviceType,
      bookingDetails: bookingDetailsConfig,
      assignedProfessional: assignedProfessional
        ? {
            professionalId: assignedProfessional.professionalId,
            name: assignedProfessional.name,
            phone: assignedProfessional.phone,
          }
        : undefined,
      address: {
        houseFlatNumber: address?.houseFlatNumber || "",
        streetArea: address?.streetArea || "",
        landMark: address?.landMark || "",
        city: address?.city || "",
        location: {
          type: "Point",
          coordinates: coords,
        },
      },
      selectedSlot: {
        slotDate: selectedSlot?.slotDate || moment().format("YYYY-MM-DD"),
        slotTime: selectedSlot?.slotTime || "10:00 AM",
      },
      payments,
      isEnquiry: Boolean(isEnquiry),
      formName: formName || "Unknown",
      createdDate: new Date(),
    });

    await booking.save();

    let razorpayOrder = null;
    if (purpose) {
      razorpayOrder = await createRazorpayOrderForBooking({
        bookingId: booking._id,
        purpose,
      });
    }

    // now generate and store payment link
    const pay_type = "auto-pay";
    const paymentLinkUrl = `${redirectionUrl}${
      booking._id
    }/${Date.now()}/${pay_type}`;

    booking.bookingDetails.paymentLink = {
      url: paymentLinkUrl,
      isActive: false, // make it true once payment gateway impl and each makePayment make it false - once payment done
      providerRef: generateProviderRef(),
    };
    const updatedBooking = await UserBooking.findByIdAndUpdate(
      booking._id,
      {
        $set: {
          "bookingDetails.paymentLink": {
            url: paymentLinkUrl,
            isActive: false,
            providerRef: generateProviderRef(),
          },
        },
      },
      { new: true },
    );

    // #11 — no admin notification on lead creation (only enquiries notify).

    res.status(201).json({
      message: "Booking created successfully",
      bookingId: updatedBooking._id,
      serviceType,
      booking,
      razorpayOrder,
    });
  } catch (error) {
    console.error("Error creating booking:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// add requestedAmount = amount, remaining = amount, prePayment=0 in the firstPayment obj
// exports.adminCreateBooking = async (req, res) => {
//   try {
//     const {
//       customer,
//       service,
//       bookingDetails = {},
//       assignedProfessional,
//       address,
//       selectedSlot,
//       formName,
//       isEnquiry,
//     } = req.body;

//     // ***************************************
//     // 🟢 CHECK USER EXISTS OR CREATE NEW USER
//     // ***************************************
//     let checkUser = await userSchema.findOne({
//       mobileNumber: customer.phone,
//     });

//     if (!checkUser) {
//       checkUser = new userSchema({
//         userName: customer.name,
//         mobileNumber: customer.phone,
//         savedAddress: {
//           uniqueCode: `ADDR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
//           address: address.streetArea,
//           houseNumber: address.houseFlatNumber,
//           landmark: address.landMark,
//           latitude: address.location.coordinates[1],
//           longitude: address.location.coordinates[0],
//           city: address.city,
//         },
//       });

//       await checkUser.save();
//     }

//     // -----------------------
//     // Basic validations
//     // -----------------------
//     if (!service || !Array.isArray(service) || service.length === 0) {
//       return res.status(400).json({ message: "Service list cannot be empty." });
//     }

//     if (
//       !address ||
//       !address.location ||
//       !Array.isArray(address.location.coordinates) ||
//       address.location.coordinates.length !== 2
//     ) {
//       return res.status(400).json({ message: "Invalid address coordinates." });
//     }

//     // detect service type
//     const serviceType = detectServiceType(formName, service);

//     // Extract fields & default values
//     let bookingAmount = Number(bookingDetails?.bookingAmount ?? 0);
//     let paidAmount = Number(bookingDetails?.paidAmount ?? 0);
//     let originalTotalAmount = Number(
//       bookingDetails?.originalTotalAmount ?? bookingDetails?.finalTotal ?? 0
//     );
//     let finalTotal =
//       Number(bookingDetails?.finalTotal ?? 0) || originalTotalAmount;

//     let amountYetToPay = 0;
//     let siteVisitCharges = 0;

//     let firstPayment = {};
//     let secondPayment = {};
//     let finalPayment = {};

//     // -----------------------
//     // Deep cleaning logic
//     // -----------------------
//     if (serviceType === "deep_cleaning") {
//       if (isEnquiry && bookingAmount > 0) {
//         amountYetToPay = Math.max(0, finalTotal - bookingAmount);

//         firstPayment = {
//           status: paidAmount > 0 ? "paid" : "pending",
//           amount: bookingAmount,
//           paidAt: paidAmount > 0 ? new Date() : null,
//           method:
//             paidAmount > 0
//               ? bookingDetails?.paymentMethod || "None"
//               : undefined,
//           //below added by kir
//           requestedAmount: bookingAmount,
//           remaining: bookingAmount,
//           prePayment: 0,
//         };

//         finalPayment = {
//           status: amountYetToPay > 0 ? "pending" : "paid",
//           amount: amountYetToPay,
//         };
//       } else {
//         paidAmount = Number(bookingDetails?.paidAmount ?? bookingAmount);
//         amountYetToPay = Math.max(0, finalTotal - paidAmount);

//         firstPayment = {
//           status: paidAmount > 0 ? "paid" : "No Payment",
//           amount: paidAmount,
//           paidAt: paidAmount > 0 ? new Date() : null,
//           method:
//             paidAmount > 0 ? bookingDetails?.paymentMethod || "None" : "None",
//         };

//         finalPayment = {
//           status: amountYetToPay > 0 ? "pending" : "paid",
//           amount: amountYetToPay,
//         };
//       }
//     }

//     // -----------------------
//     // House painting logic
//     // -----------------------
//     if (serviceType === "house_painting") {
//       siteVisitCharges = Number(bookingDetails?.bookingAmount || 0);

//       if (isEnquiry && siteVisitCharges > 0) {
//         bookingAmount = 0;
//         paidAmount = 0;
//         originalTotalAmount = 0;
//         finalTotal = 0;
//         amountYetToPay = 0;

//         firstPayment = { status: "pending", amount: 0 };
//         secondPayment = { status: "pending", amount: 0 };
//         finalPayment = { status: "pending", amount: 0 };
//       } else {
//         bookingAmount = 0;
//         paidAmount = 0;
//         originalTotalAmount = 0;
//         finalTotal = 0;
//         amountYetToPay = 0;

//         firstPayment = { status: "No Payment", amount: 0 };
//         secondPayment = { status: "pending", amount: 0 };
//         finalPayment = { status: "pending", amount: 0 };
//       }
//     }

//     // -----------------------
//     // Booking ID (display)
//     // -----------------------
//     const bookingId = generateBookingId();

//     // -----------------------
//     // Payment link (added after save)
//     // -----------------------
//     let paymentLink = {}; // 🔥 Keep empty until booking is saved

//     // -----------------------
//     // Build bookingDetails config
//     // -----------------------
//     const bookingDetailsConfig = {
//       booking_id: bookingId,
//       bookingDate: bookingDetails?.bookingDate
//         ? new Date(bookingDetails.bookingDate)
//         : new Date(),
//       bookingTime: new Date().toLocaleTimeString([], {
//         hour: "2-digit",
//         minute: "2-digit",
//         hour12: true,
//       }),
//       status: "Pending",
//       bookingAmount,
//       originalTotalAmount,
//       finalTotal:
//         finalTotal === 0 && serviceType === "deep_cleaning"
//           ? originalTotalAmount
//           : finalTotal,
//       paidAmount,
//       amountYetToPay,
//       paymentMethod: bookingDetails?.paymentMethod || "Cash",
//       paymentStatus: "Unpaid",
//       otp: generateOTP(),
//       siteVisitCharges,
//       firstPayment,
//       secondPayment,
//       finalPayment,
//       paymentLink, // initially empty
//     };

//     // -----------------------
//     // Payments array
//     // -----------------------
//     let payments = [];
//     if (!isEnquiry && paidAmount > 0) {
//       payments.push({
//         at: new Date(),
//         method: bookingDetailsConfig.paymentMethod,
//         amount: paidAmount,
//         providerRef: generateProviderRef(),

//       });
//     }

//     // -----------------------
//     // Create booking object
//     // -----------------------
//     const booking = new UserBooking({
//       customer: {
//         customerId: checkUser._id,
//         name: checkUser.userName,
//         phone: checkUser.mobileNumber,
//       },
//       service: service.map((s) => ({
//         category: s.category,
//         subCategory: s.subCategory,
//         serviceName: s.serviceName,
//         price: Number(s.price || 0),
//         quantity: Number(s.quantity || 1),
//         teamMembersRequired: Number(s.teamMembersRequired || 0),
//         duration: s.duration,
//         packageId: s.packageId,
//       })),
//       serviceType,
//       bookingDetails: bookingDetailsConfig,
//       assignedProfessional: assignedProfessional
//         ? {
//             professionalId: assignedProfessional.professionalId,
//             name: assignedProfessional.name,
//             phone: assignedProfessional.phone,
//           }
//         : undefined,
//       address: {
//         houseFlatNumber: address?.houseFlatNumber || "",
//         streetArea: address?.streetArea || "",
//         landMark: address?.landMark || "",
//         city: address?.city || "",
//         location: {
//           type: "Point",
//           coordinates: address.location.coordinates,
//         },
//       },
//       selectedSlot: {
//         slotDate:
//           selectedSlot?.slotDate || new Date().toISOString().slice(0, 10),
//         slotTime: selectedSlot?.slotTime || "10:00 AM",
//       },
//       payments,
//       isEnquiry: Boolean(isEnquiry),
//       formName: formName || "admin panel",
//       createdDate: new Date(),
//     });

//     // Save booking
//     await booking.save();

//     // --------------------------------------------
//     // 🔥 CREATE REAL PAYMENT LINK AFTER SAVE
//     // --------------------------------------------
//     // const redirectionUrl = "http://localhost:5173/checkout/payment";
//     const pay_type = "auto-pay";

//     const paymentLinkUrl = `${redirectionUrl}${
//       booking._id
//     }/${Date.now()}/${pay_type}`;

//     booking.bookingDetails.paymentLink = {
//       url: paymentLinkUrl,
//       isActive: true,
//       providerRef: generateProviderRef(),
//     };

//     await booking.save();

//     return res.status(201).json({
//       message: "Admin booking created successfully",
//       bookingId: booking._id,
//       booking,
//     });
//   } catch (error) {
//     console.error("Admin Create Booking Error:", error);
//     return res
//       .status(500)
//       .json({ message: "Server error", error: error.message });
//   }
// };

exports.adminCreateBooking = async (req, res) => {
  try {
    const {
      customer,
      service,
      bookingDetails = {},
      assignedProfessional,
      address,
      selectedSlot,
      formName,
      isEnquiry,
    } = req.body;

    // ***************************************
    // 🟢 CHECK USER EXISTS OR CREATE NEW USER
    // ***************************************
    let checkUser = await userSchema.findOne({
      mobileNumber: customer.phone,
    });

    if (!checkUser) {
      checkUser = new userSchema({
        userName: customer.name,
        mobileNumber: customer.phone,
        savedAddress: {
          uniqueCode: `ADDR-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          address: address.streetArea,
          houseNumber: address.houseFlatNumber,
          landmark: address.landMark,
          latitude: address.location.coordinates[1],
          longitude: address.location.coordinates[0],
          city: address.city,
        },
      });

      await checkUser.save();
    }

    // -----------------------
    // Basic validations
    // -----------------------
    if (!service || !Array.isArray(service) || service.length === 0) {
      return res.status(400).json({ message: "Service list cannot be empty." });
    }

    if (
      !address ||
      !address.location ||
      !Array.isArray(address.location.coordinates) ||
      address.location.coordinates.length !== 2
    ) {
      return res.status(400).json({ message: "Invalid address coordinates." });
    }

    // detect service type
    const serviceType = detectServiceType(formName, service);

    // Extract fields & default values
    let bookingAmount = Number(bookingDetails?.bookingAmount ?? 0);
    let paidAmount = Number(bookingDetails?.paidAmount ?? 0);
    let originalTotalAmount = Number(
      bookingDetails?.originalTotalAmount ?? bookingDetails?.finalTotal ?? 0,
    );
    let finalTotal =
      Number(bookingDetails?.finalTotal ?? 0) || originalTotalAmount;

    let amountYetToPay = 0;
    let siteVisitCharges = 0;

    let firstPayment = {};
    let secondPayment = {};
    let finalPayment = {};

    // -----------------------
    // Deep cleaning logic
    // -----------------------
    if (serviceType === "deep_cleaning") {
      if (isEnquiry && bookingAmount > 0) {
        amountYetToPay = Math.max(0, finalTotal - bookingAmount);

        firstPayment = {
          status: paidAmount > 0 ? "paid" : "pending",
          // amount: bookingAmount,
          amount: 0,
          paidAt: paidAmount > 0 ? new Date() : null,
          method:
            paidAmount > 0
              ? bookingDetails?.paymentMethod || "None"
              : undefined,
          //below added by kir
          requestedAmount: bookingAmount,
          remaining: bookingAmount,
          prePayment: 0,
        };

        // finalPayment = {
        //   status: amountYetToPay > 0 ? "pending" : "paid",
        //   amount: amountYetToPay,
        // };
      } else {
        paidAmount = Number(bookingDetails?.paidAmount ?? bookingAmount);
        amountYetToPay = Math.max(0, finalTotal - paidAmount);

        firstPayment = {
          status: paidAmount > 0 ? "paid" : "No Payment",
          amount: 0,
          paidAt: paidAmount > 0 ? new Date() : null,
          method:
            paidAmount > 0 ? bookingDetails?.paymentMethod || "None" : "None",
        };

        // finalPayment = {
        //   status: amountYetToPay > 0 ? "pending" : "paid",
        //   amount: amountYetToPay,
        // };
      }
    }

    // -----------------------
    // House painting logic
    // -----------------------
    if (serviceType === "house_painting") {
      siteVisitCharges = Number(bookingDetails?.bookingAmount || 0);

      if (isEnquiry && siteVisitCharges > 0) {
        bookingAmount = 0;
        paidAmount = 0;
        originalTotalAmount = 0;
        finalTotal = 0;
        amountYetToPay = 0;

        firstPayment = { status: "pending", amount: 0 };
        secondPayment = { status: "pending", amount: 0 };
        finalPayment = { status: "pending", amount: 0 };
      } else {
        bookingAmount = 0;
        paidAmount = 0;
        originalTotalAmount = 0;
        finalTotal = 0;
        amountYetToPay = 0;
        firstPayment = { status: "pending", amount: 0 };
        secondPayment = { status: "pending", amount: 0 };
        finalPayment = { status: "pending", amount: 0 };
      }
    }

    // -----------------------
    // Booking ID (display)
    // -----------------------
    const bookingId = generateBookingId();

    // -----------------------
    // Payment link (added after save)
    // -----------------------
    let paymentLink = {}; // 🔥 Keep empty until booking is saved

    // -----------------------
    // Build bookingDetails config
    // -----------------------
    const bookingDetailsConfig = {
      booking_id: bookingId,
      bookingDate: bookingDetails?.bookingDate
        ? new Date(bookingDetails.bookingDate)
        : new Date(),
      bookingTime: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata",
      }),
      status: "Pending",
      bookingAmount,
      originalTotalAmount,
      finalTotal:
        finalTotal === 0 && serviceType === "deep_cleaning"
          ? originalTotalAmount
          : finalTotal,
      paidAmount,
      amountYetToPay,
      paymentMethod: bookingDetails?.paymentMethod || "Cash",
      paymentStatus: "Unpaid",
      otp: generateOTP(),
      siteVisitCharges,
      firstPayment,
      secondPayment,
      finalPayment,
      paymentLink, // initially empty
    };

    // -----------------------
    // Payments array
    // -----------------------
    let payments = [];
    if (!isEnquiry && paidAmount > 0) {
      payments.push({
        at: new Date(),
        method: bookingDetailsConfig.paymentMethod,
        amount: paidAmount,
        providerRef: generateProviderRef(),
      });
    }

    // Slot-conflict guard: admin is assigning a specific vendor — verify
    // that vendor doesn't already have an overlapping booking at this time.
    if (assignedProfessional?.professionalId && selectedSlot?.slotDate && selectedSlot?.slotTime) {
      const dur = computeBookingDuration({
        serviceType,
        service: service.map((s) => ({ duration: Number(s.duration) || 0 })),
      });
      if (dur) {
        try {
          await validateVendorSlotAvailable({
            vendorId: assignedProfessional.professionalId,
            date: selectedSlot.slotDate,
            slotTime: selectedSlot.slotTime,
            durationMinutes: dur,
            serviceType,
          });
        } catch (e) {
          return res.status(e.status || 409).json({
            success: false,
            message: e.message || "Slot conflict",
          });
        }
      }
    }

    // -----------------------
    // Create booking object
    // -----------------------
    const booking = new UserBooking({
      customer: {
        customerId: checkUser._id,
        name: checkUser.userName,
        phone: checkUser.mobileNumber,
      },
      service: service.map((s) => ({
        category: s.category,
        subCategory: s.subCategory,
        serviceName: s.serviceName,
        price: Number(s.price || 0),
        quantity: Number(s.quantity || 1),
        teamMembersRequired: Number(s.teamMembersRequired || 0),
        duration: s.duration,
        packageId: s.packageId,
        coinDeduction: Number(s.coinDeduction || 0),
      })),
      serviceType,
      bookingDetails: bookingDetailsConfig,
      assignedProfessional: assignedProfessional
        ? {
            professionalId: assignedProfessional.professionalId,
            name: assignedProfessional.name,
            phone: assignedProfessional.phone,
          }
        : undefined,
      address: {
        houseFlatNumber: address?.houseFlatNumber || "",
        streetArea: address?.streetArea || "",
        landMark: address?.landMark || "",
        city: address?.city || "",
        location: {
          type: "Point",
          coordinates: address.location.coordinates,
        },
      },
      selectedSlot: {
        slotDate:
          selectedSlot?.slotDate || new Date().toISOString().slice(0, 10),
        slotTime: selectedSlot?.slotTime || "10:00 AM",
      },
      payments,
      isEnquiry: Boolean(isEnquiry),
      formName: formName || "admin panel",
      createdDate: new Date(),
    });

    // Save booking
    await booking.save();

    // #4 — A real lead created for the same phone + service converts any
    // existing OPEN enquiry for that phone/service. Dismiss those enquiries so
    // they drop out of the New Enquiries list (they're now this lead).
    if (!isEnquiry) {
      try {
        const staleEnquiries = await UserBooking.find(
          {
            _id: { $ne: booking._id },
            "customer.phone": booking?.customer?.phone,
            serviceType,
            isEnquiry: true,
            isDismmised: { $ne: true },
          },
          { _id: 1 },
        ).lean();
        if (staleEnquiries.length) {
          const ids = staleEnquiries.map((e) => e._id);
          await UserBooking.updateMany(
            { _id: { $in: ids } },
            { $set: { isDismmised: true } },
          );
          // #11 — also remove those enquiries' "New Enquiry" admin
          // notifications so nothing lingers pointing to /enquiry-details.
          await notificationSchema.deleteMany({
            bookingId: { $in: ids.map((id) => String(id)) },
            notificationType: "NEW_ENQUIRY_CREATED",
          });
        }
      } catch (e) {
        console.error(
          "[adminCreateBooking] enquiry->lead cleanup failed:",
          e?.message,
        );
      }
    }

    // --------------------------------------------
    // 🔥 CREATE REAL PAYMENT LINK AFTER SAVE
    // --------------------------------------------
    // const redirectionUrl = "http://localhost:5173/checkout/payment";
    const pay_type = "auto-pay";

    const paymentLinkUrl = `${redirectionUrl}${
      booking._id
    }/${Date.now()}/${pay_type}`;

    booking.bookingDetails.paymentLink = {
      url: paymentLinkUrl,
      isActive: true,
      providerRef: generateProviderRef(),
      ...(serviceType === "deep_cleaning" ? { installmentStage: "first" } : {}),
    };

    await booking.save();

    // Auto fan-out to all eligible city vendors when admin creates a real
    // lead (isEnquiry === false). Skipped for enquiries — those convert
    // later (via payment.service or admin promote) and fan out then.
    // Fire-and-forget: a fan-out failure must not roll back the booking.
    try {
      const fresh = await UserBooking.findById(booking._id).lean();
      if (fresh) {
        // Send the Booking Confirmation ONLY for a real lead. An enquiry is not
        // yet confirmed (payment/site-visit pending), so sending a "Booking
        // Confirmation" to an enquiry customer is wrong (WhatsApp bug #10).
        if (!isEnquiry) {
          await sendBookingConfirmation(fresh);
          // Fan out to vendors only for real leads. Await (not fire-and-forget)
          // so the invite/push isn't dropped when the response returns on Render.
          await fanOutLeadToEligibleVendors(fresh);
        }
      }
    } catch (e) {
      console.error("[adminCreateBooking] post-create tasks failed:", e?.message);
    }

    // #11 — notify admin ONLY for an enquiry, never for a lead. A lead created
    // from the admin panel produces no admin notification.
    if (isEnquiry) {
      try {
        await notificationSchema.create({
          bookingId: booking._id,
          notificationType: "NEW_ENQUIRY_CREATED",
          thumbnailTitle: "New Enquiry",
          message: `New ${String(serviceType || "").replace(/_/g, " ")} enquiry created by admin${
            booking?.customer?.name ? ` for ${booking.customer.name}` : ""
          }`,
          status: "unread",
          created_at: new Date(),
          notifyTo: "admin",
        });
      } catch (e) {
        console.error("[adminCreateBooking] admin notify failed:", e?.message);
      }
    }

    // Bust the slot cache for this booking's date so the next slot query
    // for any nearby customer reflects this new commitment (Issue #2).
    const newSlotDate = booking?.selectedSlot?.slotDate;
    if (newSlotDate) {
      invalidateForDate(newSlotDate).catch((err) =>
        console.error("[adminCreateBooking] cache invalidate failed:", err?.message),
      );
    }

    return res.status(201).json({
      message: "Admin booking created successfully",
      bookingId: booking._id,
      booking,
    });
  } catch (error) {
    console.error("Admin Create Booking Error:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
};
// exports.getAllBookings = async (req, res) => {
//   try {
//     const { service, city, timePeriod, startDate, endDate } = req.query;
//     console.log({ service, city, timePeriod, startDate, endDate });

//     const filter = buildFilter({ service, city, startDate, endDate });
//     const bookings = await UserBooking.find(filter).sort({ createdAt: -1 });

//     res.status(200).json({ bookings });
//   } catch (error) {
//     console.error("Error fetching bookings:", error);
//     res.status(500).json({ message: "Server error" });
//   }
// };

// exports.getAllLeadsBookings = async (req, res) => {
//   try {
//     const { service, city, timePeriod, startDate, endDate } = req.query;
//     console.log({ service, city, timePeriod, startDate, endDate });

//     const filter = buildFilter({
//       service,
//       city,
//       startDate,
//       endDate,
//       isEnquiry: false,
//     });

//     const bookings = await UserBooking.find(filter).sort({ createdAt: -1 });
//     res.status(200).json({ allLeads: bookings });
//   } catch (error) {
//     console.error("Error fetching all leads:", error);
//     res.status(500).json({ message: "Server error" });
//   }
// };

// exports.getAllEnquiries = async (req, res) => {
//   try {
//     const { service, city, timePeriod, startDate, endDate } = req.query;
//     console.log({ service, city, timePeriod, startDate, endDate });

//     const filter = buildFilter({
//       service,
//       city,
//       startDate,
//       endDate,
//       isEnquiry: true,
//     });

//     const bookings = await UserBooking.find(filter).sort({ createdAt: -1 });
//     res.status(200).json({ allEnquies: bookings });
//   } catch (error) {
//     console.error("Error fetching all enquiries:", error);
//     res.status(500).json({ message: "Server error" });
//   }
// };

exports.getAllBookings = async (req, res) => {
  try {
    const filter = buildFilter(req.query);

    const bookings = await UserBooking.find(filter)
      .sort({ createdAt: -1 })
      .lean(); // 🚀 performance boost for large datasets

    res.status(200).json({ bookings });
  } catch (error) {
    console.error("Error fetching bookings:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getAllLeadsBookings = async (req, res) => {
  try {
    const filter = buildFilter({
      ...req.query,
      isEnquiry: false,
    });

    const bookings = await UserBooking.find(filter)
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({ allLeads: bookings });
  } catch (error) {
    console.error("Error fetching all leads:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// ===========================================================================
// MONEY DASHBOARD — unified feed for the admin Money Dashboard (per spec).
// Returns the 7 summary metrics + a Paid list + a Pending list, where each
// row carries a transaction `type` (customer_payment | cash_payment | refund |
// manual_payment | coins_sold) so the admin can render type-conditional cells.
// Filters: city, service, startDate, endDate (date applied per-transaction).
// ===========================================================================
exports.getMoneyDashboard = async (req, res) => {
  try {
    const ManualPayment = require("../../models/user/manualPayment");
    const VendorTransaction = require("../../models/vendor/wallet"); // exports walletTransaction

    const { service, city, startDate, endDate } = req.query;

    const start = startDate ? new Date(startDate) : null;
    const end = endDate ? new Date(endDate) : null;
    if (end) end.setHours(23, 59, 59, 999);
    const hasDateFilter = !!(start || end);
    const inRange = (d) => {
      if (!d) return false;
      const t = new Date(d).getTime();
      if (Number.isNaN(t)) return false;
      if (start && t < start.getTime()) return false;
      if (end && t > end.getTime()) return false;
      return true;
    };
    const passDate = (d) => (!hasDateFilter ? true : inRange(d));

    const norm = (v) => String(v || "").trim().toLowerCase();
    const cityMatches = (c) =>
      !city || city === "All Cities" || norm(c) === norm(city);
    const serviceMatches = (s) =>
      !service || service === "All Services" || norm(s) === norm(service);

    const svcLabel = (st) =>
      st === "house_painting"
        ? "House Painting"
        : st === "deep_cleaning"
        ? "Deep Cleaning"
        : String(st || "").replace(/_/g, " ");

    const CANCELLED = new Set([
      "Customer Cancelled",
      "Admin Cancelled",
      "Cancelled",
      "Cancelled Rescheduled",
      "Customer Unreachable",
      "Customer Denied",
    ]);

    const remarkFor = (p) => {
      if (p?.purpose) return String(p.purpose);
      if (p?.installment)
        return `${String(p.installment).charAt(0).toUpperCase()}${String(
          p.installment,
        ).slice(1)} installment`;
      return "";
    };

    // ---- bookings (city/service filtered; date applied per-transaction) ----
    const bQuery = { isEnquiry: false };
    if (service && service !== "All Services")
      bQuery["service.category"] = service;
    if (city && city !== "All Cities") {
      const esc = String(city).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      bQuery["address.city"] = { $regex: new RegExp(`^${esc}$`, "i") };
    }
    const bookings = await UserBooking.find(bQuery).lean();

    const paid = [];
    const pending = [];
    let totalSales = 0;
    let onlinePayment = 0;
    let cashPayment = 0;
    let amountYetToBeCollected = 0;
    let amountUnpaid = 0;

    for (const b of bookings) {
      const bd = b.bookingDetails || {};
      const custName = b.customer?.name || "";
      const vendor = b.assignedProfessional?.name || "";
      const svc = svcLabel(b.serviceType);
      const cty = b.address?.city || "";
      const bookingId = bd.booking_id || "";
      const mongoId = String(b._id);
      const isCancelled = CANCELLED.has(bd.status);

      // -- paid customer / cash payments --
      // #5c: read the REAL payment ledger, which lives at the ROOT of the
      // booking (`b.payments`), NOT under bookingDetails. The old code read
      // `bd.payments` — which never exists — so payHistory was always empty and
      // every booking fell back to the milestone summary. That milestone path
      // (a) missed the House Painting site-visit charge entirely (it is never a
      // milestone), (b) collapsed a part-cash/part-online installment into one
      // row with a single method, and (c) carried no payment id. The root
      // `payments[]` array is a clean, de-duplicated ledger — one entry per real
      // transaction, each with its own amount / method / purpose / providerRef /
      // timestamp — so mapping it one-to-one fixes all three:
      //   - site_visit rows now appear (#5c "Site Visit Charges"),
      //   - a cash part and an online part become TWO separate rows with
      //     different invoice numbers and the online payment id (#5c cash+online),
      //   - the razorpay payment id is shown instead of an empty value (#5a).
      // Milestones remain the fallback only for legacy bookings that have no
      // payments[] ledger, so nothing is double-counted (we use one source OR
      // the other per booking, never both).
      const payHistory = (b.payments || []).filter((p) => Number(p.amount) > 0);
      const paidEntries = payHistory.length
        ? payHistory.map((p, idx) => ({
            installment: p.installment || String(idx + 1),
            amount: Number(p.amount || 0),
            at: p.at,
            method: p.method,
            // Prefer the actual razorpay payment id; fall back to providerRef
            // (which for online installments is the order id).
            providerRef: p.razorpayPaymentId || p.providerRef,
            purpose: p.purpose,
            seq: idx, // used to keep split-payment invoice numbers unique
          }))
        : [
            ["first", bd.firstPayment],
            ["second", bd.secondPayment],
            ["final", bd.finalPayment],
          ]
            .filter(([, m]) => m && m.status === "paid" && Number(m.amount) > 0)
            .map(([inst, m], idx) => ({
              installment: inst,
              amount: Number(m.amount || 0),
              at: m.paidAt,
              method: m.method,
              providerRef: null,
              purpose: null,
              seq: idx,
            }));

      paidEntries.forEach((p, idx) => {
        const amt = Number(p.amount || 0);
        if (amt <= 0) return;
        if (!passDate(p.at)) return;
        const isCash = p.method === "Cash";
        totalSales += amt;
        if (isCash) cashPayment += amt;
        else onlinePayment += amt;
        paid.push({
          type: isCash ? "cash_payment" : "customer_payment",
          // Include the sequence so a split cash+online installment produces two
          // distinct invoice numbers (#5c) rather than colliding on one.
          invoiceNumber: `INV-${bookingId || mongoId.slice(-6)}-${
            p.installment || "pay"
          }-${(p.seq ?? idx) + 1}`,
          amount: amt,
          dateTime: p.at,
          customerName: custName,
          bookingId,
          bookingMongoId: mongoId,
          paymentId: isCash ? "Cash" : p.providerRef || "",
          vendor,
          remark: remarkFor(p),
          service: svc,
          city: cty,
        });
      });

      // -- refunds --
      // #1a/#1b: one paid-list row per refund, dated when that refund was
      // made (bookingDetails.refunds ledger). Previously a booking produced a
      // single row for its cumulative refundAmount, dated at the booking's
      // last update (refundedAt was missing from the schema and never
      // saved), so refunds on ongoing HP projects and DC jobs drifted out of
      // the selected date range or merged into one row. Any part of the total
      // not in the ledger (refunds from before it existed, or a total edited
      // down) is shown as one extra adjustment row so Total Sales still nets
      // exactly bookingDetails.refundAmount.
      const refundTotal = Number(bd.refundAmount || 0);
      const refundLedger = (Array.isArray(bd.refunds) ? bd.refunds : []).filter(
        (r) => Number(r?.amount) > 0,
      );
      // Bookings have no root timestamps (updatedAt/createdAt are undefined),
      // so older refunds had NO date and vanished whenever a date filter was
      // applied. createdDate always exists, so it is the last fallback.
      // Pending points #1 — undated (pre-ledger) refunds use a date that never
      // changes. refundedAt was used before, but every NEW refund overwrites
      // it, which moved the older refund rows to the new refund's date.
      const legacyWhen = bd.cancelApprovedAt || b.createdDate;
      const refundRows = refundLedger.map((r) => ({
        amount: Number(r.amount),
        at: r.at || legacyWhen,
      }));
      const ledgerSum = refundRows.reduce((s, r) => s + r.amount, 0);
      const unlogged = refundTotal - ledgerSum;
      if (Math.abs(unlogged) > 0.001 && (refundTotal > 0 || ledgerSum > 0)) {
        refundRows.push({ amount: unlogged, at: legacyWhen });
      }
      refundRows.forEach((r, idx) => {
        if (!passDate(r.at)) return;
        totalSales -= r.amount;
        paid.push({
          type: "refund",
          // Stable numbering: the first refund is always REF-<id>, later ones
          // -2, -3… (the ledger is append-only), so adding a refund never
          // renames the earlier rows.
          invoiceNumber: `REF-${bookingId || mongoId.slice(-6)}${
            idx > 0 ? `-${idx + 1}` : ""
          }`,
          amount: -r.amount,
          dateTime: r.at,
          customerName: custName,
          bookingId,
          bookingMongoId: mongoId,
          paymentId: "Refund",
          vendor,
          remark: "Refund",
          service: svc,
          city: cty,
        });
      });

      // -- outstanding / pending for this booking --
      // #6c: a House Painting lead only belongs in the pending list once the
      // booking payment is successful (status Hired onwards / firstPayment
      // paid / a hiring date exists). Before that — quote finalised, survey,
      // negotiation, pending-hiring — it must NOT appear, and its amount must
      // not count toward "Amount yet to be collected". A cancelled project is
      // already excluded by !isCancelled, which also removes it from pending.
      // Deep Cleaning keeps its existing behaviour (booking payment is its
      // first payment, so its pending = the final payment).
      const isHP = b.serviceType === "house_painting";
      const hpHired =
        bd.status === "Hired" ||
        bd.status === "Project Ongoing" ||
        bd.status === "Waiting for final payment" ||
        bd.status === "Project Completed" ||
        bd.status === "Job Ongoing" ||
        bd.status === "Job Completed" ||
        bd?.firstPayment?.status === "paid" ||
        !!b?.assignedProfessional?.hiring?.hiredDate;
      const pendingAllowed = isHP ? hpHired : true;

      if (!isCancelled && pendingAllowed) {
        const finalTotal = Number(bd.finalTotal || 0);
        const paidAmt = Number(bd.paidAmount || 0);
        const yet = Number(
          bd.amountYetToPay != null ? bd.amountYetToPay : Math.max(0, finalTotal - paidAmt),
        );
        if (yet > 0) {
          amountYetToBeCollected += yet;
          if (paidAmt <= 0) amountUnpaid += yet;
          const when = b.updatedAt || b.createdAt;
          pending.push({
            type: "customer_payment",
            amount: yet,
            dateTime: when,
            customerName: custName,
            bookingId,
            bookingMongoId: mongoId,
            vendor,
            remark: bd?.paymentLink?.installmentStage || "",
            service: svc,
            city: cty,
          });
        }
      }
    }

    // ---- manual payments (context != coins) ----
    const manuals = await ManualPayment.find({ context: { $ne: "coins" } }).lean();
    for (const m of manuals) {
      if (!serviceMatches(m.service) || !cityMatches(m.city)) continue;
      const amt = Number(m.amount || 0);
      const status = m.payment?.status;
      if (status === "Paid") {
        const when = m.payment?.paidAt || m.updatedAt || m.createdAt;
        if (!passDate(when)) continue;
        totalSales += amt;
        const isCash = m.payment?.method === "Cash";
        if (isCash) cashPayment += amt;
        else onlinePayment += amt;
        paid.push({
          type: "manual_payment",
          invoiceNumber: `MAN-${String(m._id).slice(-6)}`,
          amount: amt,
          dateTime: when,
          customerName: m.name || "",
          bookingId: "Manual payment",
          bookingMongoId: null,
          paymentId: isCash ? "Cash" : m.payment?.providerRef || "",
          vendor: "",
          remark: m.context || "",
          service: m.service || "",
          city: m.city || "",
        });
      } else if (status === "Pending") {
        const when = m.createdAt;
        // #6d/#7d: a manual / buy-coins payment link auto-expires 24h after it
        // is created. An expired, still-unpaid link must not appear in (or
        // count toward) the pending list. The expiry cron flips these to
        // "Failed"; this guard also covers the few minutes before it runs.
        const ageMs = Date.now() - new Date(when).getTime();
        if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) continue;
        // #6e: the pending list reacts only to the city/service filters, never
        // to the selected time frame — so NO passDate() filter here (the old
        // `if (!passDate(when)) continue;` has been removed).
        // #2: manual pending payments were shown in the pending list but their
        // amount was never added to "Amount yet to be collected". Count it now.
        amountYetToBeCollected += amt;
        pending.push({
          type: "manual_payment",
          amount: amt,
          dateTime: when,
          customerName: m.name || "",
          bookingId: "Manual payment",
          bookingMongoId: null,
          vendor: "",
          remark: m.context || "",
          service: m.service || "",
          city: m.city || "",
        });
      }
    }

    // ---- coins sold (manual coin sales + wallet recharges) ----
    let coinsSold = 0; // count of coins
    let incomeFromCoins = 0; // money from coins
    const coinManuals = await ManualPayment.find({
      type: "vendor",
      context: "coins",
      "payment.status": "Paid",
    }).lean();
    // #1c/#1d: coin purchases are real money received, so they now count
    // toward Total Sales (and the online/cash split), not only "Income from
    // Coins". With a specific service selected, only coins bought by vendors
    // of that service are counted, so the filtered Total Sales stays correct.
    const vendorSvcLabel = (st) => {
      const s = norm(st);
      if (s.includes("paint")) return "House Painting";
      if (s.includes("clean")) return "Deep Cleaning";
      return "";
    };
    const coinServiceMatches = (vendorSvc) =>
      !service || service === "All Services" || norm(vendorSvc) === norm(service);

    for (const m of coinManuals) {
      if (!cityMatches(m.city)) continue;
      // Manual coin sales carry the service chosen on the admin form.
      if (!coinServiceMatches(m.service)) continue;
      const when = m.payment?.paidAt || m.createdAt;
      if (!passDate(when)) continue;
      const amt = Number(m.amount || 0);
      incomeFromCoins += amt;
      totalSales += amt;
      if (m.payment?.method === "Cash") cashPayment += amt;
      else onlinePayment += amt;
      paid.push({
        type: "coins_sold",
        invoiceNumber: `COIN-${String(m._id).slice(-6)}`,
        amount: amt,
        dateTime: when,
        customerName: m.name || "",
        bookingId: "Coins",
        bookingMongoId: null,
        paymentId: m.payment?.providerRef || "",
        vendor: m.name || "",
        remark: "Coins",
        service: "Coins",
        city: m.city || "",
      });
    }
    const walletRecharges = await VendorTransaction.find({
      transactionType: "wallet recharge",
      type: "added",
    }).lean();
    // Vendor app Buy Coins: look up each vendor so the row shows who bought
    // and the city/service filters apply (they were ignored before).
    const rechargeVendorIds = [
      ...new Set(walletRecharges.map((w) => String(w.vendorId || "")).filter(Boolean)),
    ];
    const rechargeVendors = rechargeVendorIds.length
      ? await vendorAuthSchema
          .find({ _id: { $in: rechargeVendorIds } }, { vendor: 1 })
          .lean()
      : [];
    const vendorById = new Map(rechargeVendors.map((v) => [String(v._id), v.vendor || {}]));

    for (const w of walletRecharges) {
      const when = w.createdAt || w.at || w.date;
      if (!passDate(when)) continue;
      const v = vendorById.get(String(w.vendorId)) || {};
      if (!cityMatches(v.city)) continue;
      if (!coinServiceMatches(vendorSvcLabel(v.serviceType))) continue;
      const money = Number(w.totalPaid || 0);
      incomeFromCoins += money;
      totalSales += money;
      onlinePayment += money; // Razorpay
      coinsSold += Number(w.coin || 0);
      paid.push({
        type: "coins_sold",
        invoiceNumber: `COIN-${String(w._id).slice(-6)}`,
        amount: money,
        dateTime: when,
        customerName: v.vendorName || "",
        bookingId: "Coins",
        bookingMongoId: null,
        paymentId: w.providerRef || "",
        vendor: v.vendorName || "",
        remark: `${Number(w.coin || 0)} coins`,
        service: "Coins",
        city: v.city || "",
      });
    }

    paid.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
    pending.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));

    const r = (n) => Math.round(Number(n) || 0);
    return res.status(200).json({
      success: true,
      summary: {
        totalSales: r(totalSales),
        amountYetToBeCollected: r(amountYetToBeCollected),
        amountUnpaid: r(amountUnpaid),
        coinsSold: r(coinsSold),
        incomeFromCoins: r(incomeFromCoins),
        onlinePayment: r(onlinePayment),
        cashPayment: r(cashPayment),
      },
      paid,
      pending,
    });
  } catch (error) {
    console.error("getMoneyDashboard error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

exports.getAllEnquiries = async (req, res) => {
  try {
    const filter = buildFilter({
      ...req.query,
      isEnquiry: true,
    });

    const bookings = await UserBooking.find(filter)
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({ allEnquies: bookings });
  } catch (error) {
    console.error("Error fetching all enquiries:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getPendingLeads = async (req, res) => {
  try {
    const { service, city, timePeriod, startDate, endDate } = req.query;

    const filter = buildFilter({
      service,
      city,
      startDate,
      endDate,
      timePeriod,
      isEnquiry: false,
    });

    // Apply Pending filter
    filter["bookingDetails.status"] = "Pending";

    const bookings = await UserBooking.find(filter).sort({ createdAt: -1 });

    // IMPORTANT → Return same key as old API so frontend works
    res.status(200).json({ allLeads: bookings });
  } catch (error) {
    console.error("Error fetching pending leads:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getNonPendingLeads = async (req, res) => {
  try {
    const { service, city, timePeriod, startDate, endDate } = req.query;

    const filter = buildFilter({
      service,
      city,
      timePeriod,
      startDate,
      endDate,
      isEnquiry: false,
    });

    // Exclude Pending status
    filter["bookingDetails.status"] = { $ne: "Pending" };

    const bookings = await UserBooking.find(filter).sort({ createdAt: -1 });

    // IMPORTANT → Return same key as /get-all-leads
    res.status(200).json({ allLeads: bookings });
  } catch (error) {
    console.error("Error fetching non-pending leads:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// ---------------------------------------
// 🔧 Shared Helper Function: buildFilter()
// ---------------------------------------
// exports.getNonPendingLeads = async (req, res) => {
//   try {
//     const { service, city, timePeriod, startDate, endDate } = req.query;

//     const filter = buildFilter({
//       service,
//       city,
//       timePeriod,
//       startDate,
//       endDate,
//       isEnquiry: false,
//     });

//     /* ------------------ STATUS FILTER ------------------ */
//     filter["bookingDetails.status"] = {
//       $nin: ["Pending", ...CANCELLED_STATUSES],
//     };

//     const bookings = await UserBooking
//       .find(filter)
//       .sort({ createdAt: -1 })
//       .lean(); // 🚀 large DB optimization

//     // IMPORTANT → keep same response key
//     res.status(200).json({ allLeads: bookings });
//   } catch (error) {
//     console.error("Error fetching non-pending leads:", error);
//     res.status(500).json({ message: "Server error" });
//   }
// };

function buildFilter({ service, city, startDate, endDate, isEnquiry }) {
  const filter = {};

  if (typeof isEnquiry === "boolean") {
    filter.isEnquiry = isEnquiry;
  }

  // ✅ Filter by service
  if (service && service !== "All Services") {
    filter["service.category"] = service;
  }

  // ✅ Filter by city (using both address.city and fallback regex)
  if (city && city !== "All Cities") {
    const dbCity = citiesObj?.[city] || city;
    filter.$or = [
      { "address.city": { $regex: new RegExp(`^${dbCity}$`, "i") } },
      { "address.streetArea": { $regex: dbCity, $options: "i" } },
    ];
  }

  // ✅ Filter by date range
  if (startDate || endDate) {
    filter["bookingDetails.bookingDate"] = {};
    if (startDate) {
      filter["bookingDetails.bookingDate"].$gte = new Date(startDate);
    }
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      filter["bookingDetails.bookingDate"].$lte = end;
    }
  }

  return filter;
}

exports.getBookingsByBookingId = async (req, res) => {
  try {
    const booking = await UserBooking.findById({ _id: req.params.id });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }
    // console.log("get-bookings-by-bookingid", booking)
    res.status(200).json({ booking });
  } catch (error) {
    console.error("Error fetching booking by bookingId:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getBookingsByCustomerId = async (req, res) => {
  try {
    const { customerId } = req.params;

    const bookings = await UserBooking.find({
      "customer.customerId": customerId,
    }).sort({ createdAt: -1 });

    if (!bookings || bookings.length === 0) {
      return res
        .status(404)
        .json({ message: "No bookings found for this customer" });
    }

    res.status(200).json({ bookings });
  } catch (error) {
    console.error("Error fetching bookings by customerId:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getBookingForNearByVendorsDeepCleaning = async (req, res) => {
  try {
    const { lat, long } = req.params;
    if (!lat || !long) {
      return res.status(400).json({ message: "Coordinates required" });
    }

    const now = new Date();

    const todayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    )
      .toISOString()
      .slice(0, 10);

    const dayAfterTomorrow = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2),
    );
    const dayAfterTomorrowStr = dayAfterTomorrow.toISOString().slice(0, 10);

    const nearbyBookings = await UserBooking.find({
      "address.location": {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(long), parseFloat(lat)],
          },
          $maxDistance: 5000,
        },
      },
      isEnquiry: false,
      "service.category": "Deep Cleaning",
      "bookingDetails.status": "Pending",
      "selectedSlot.slotDate": {
        $gte: todayStart,
        $lt: dayAfterTomorrowStr,
      },
    }).sort({ createdAt: -1 });

    const nowMoment = moment.tz(TZ);

    const filteredBookings = nearbyBookings.filter((booking) => {
      const slotDateObj = booking.selectedSlot?.slotDate;
      const slotTimeStr = booking.selectedSlot?.slotTime;
      if (!slotDateObj || !slotTimeStr) return false;

      const slotDateMoment = moment.tz(slotDateStr, "YYYY-MM-DD", TZ);
      const slotDateTime = moment.tz(
        `${slotDateStr} ${slotTimeStr}`,
        "YYYY-MM-DD hh:mm A",
        TZ,
      );

      // const slotDateMoment = moment(slotDateObj);
      const slotDateStr = slotDateMoment.format("YYYY-MM-DD");
      // const slotDateTime = moment(
      //   `${slotDateStr} ${slotTimeStr}`,
      //   "YYYY-MM-DD hh:mm A",
      // );

      // Today: keep only future-times
      if (slotDateMoment.isSame(nowMoment, "day")) {
        return slotDateTime.isAfter(nowMoment);
      }
      // Tomorrow: keep all
      if (slotDateMoment.isSame(nowMoment.clone().add(1, "day"), "day")) {
        return true;
      }
      // Should not reach here due to date range, but just in case
      return false;
    });

    if (!filteredBookings.length) {
      return res.status(200).json({ success: true, bookings: [] });
    }

    res.status(200).json({ bookings: filteredBookings });
  } catch (error) {
    console.error("Error finding nearby bookings:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// deep cleaning metric
/* -------------------------------------------------------------------------
   Shared performance-metric helpers (Performance Dashboard spec).
   Used by the two vendor-app endpoints below. Field paths verified against
   the UserBooking model:
     - booking_payment_received_datetime -> assignedProfessional.hiring.hiredDate
       || bookingDetails.firstPayment.paidAt
     - survey_start_time / start_job_time -> assignedProfessional.startedDate
     - booking_datetime -> createdDate
     - scheduled slot -> selectedSlot.{slotDate,slotTime}
     - project total (excl. site visit, new total on scope change) -> finalTotal
     - final payment -> bookingDetails.finalPayment.status === "paid"
------------------------------------------------------------------------- */
const PERF_CANCELLED = new Set([
  "Customer Cancelled",
  "Admin Cancelled",
  "Cancelled",
  "Cancelled Rescheduled",
  "Customer Unreachable",
  "Customer Denied",
]);
const perfCreatedAt = (l) => l.createdDate || l.createdAt || null;
const perfProjectTotal = (l) => Number(l.bookingDetails?.finalTotal || 0);
const perfHiredAt = (l) =>
  l.assignedProfessional?.hiring?.hiredDate ||
  l.bookingDetails?.firstPayment?.paidAt ||
  null;
const perfIsHired = (l) => {
  const s = (l.bookingDetails?.status || "").toString().trim().toLowerCase();
  return (
    !!perfHiredAt(l) ||
    l.bookingDetails?.firstPayment?.status === "paid" ||
    [
      "hired",
      "project ongoing",
      "waiting for final payment",
      "project completed",
      "job ongoing",
      "job completed",
    ].includes(s)
  );
};
const perfSurveyAt = (l) => l.assignedProfessional?.startedDate || null;
const perfFinalPaid = (l) =>
  l.bookingDetails?.finalPayment?.status === "paid";
const perfInMonth = (d, start, end) => {
  if (!d) return false;
  const t = new Date(d).getTime();
  return Number.isFinite(t) && t >= start && t <= end;
};
// On-Time: start_job_time <= slot + 30 min grace. null => job not started.
const perfOnTimeStatus = (l) => {
  const sd = l.selectedSlot?.slotDate;
  const st = l.selectedSlot?.slotTime;
  const started = l.assignedProfessional?.startedDate;
  const startedT = l.assignedProfessional?.startedTime;
  if (!started || !sd || !st) return null;
  const slotM = moment(`${sd} ${st}`, "YYYY-MM-DD hh:mm A");
  const startM = startedT
    ? moment(
        `${moment(started).format("YYYY-MM-DD")} ${startedT}`,
        "YYYY-MM-DD hh:mm A",
      )
    : moment(started);
  if (!slotM.isValid() || !startM.isValid()) return null;
  return startM.diff(slotM, "minutes") <= 30;
};
// A lead is relevant to a vendor if invited OR assigned to them. (Legacy — this
// over-counts: a single lead broadcast to many vendors showed in all of their
// performance numbers. Kept only for reference; use perfLeadBelongsToVendor.)
const perfRelevantToVendor = (l, vendorId) =>
  (l.invitedVendors || []).some(
    (v) => String(v.professionalId) === String(vendorId),
  ) ||
  String(l.assignedProfessional?.professionalId || "") === String(vendorId);

// #2/#6/#7 — a lead belongs to a vendor's performance ONLY when that vendor
// actually took it, i.e. they are the assigned professional (the vendor who
// accepted/responded; first-accept-wins supersedes the rest). This makes every
// metric vendor-specific and counts each broadcast lead for exactly one vendor,
// instead of counting it for every vendor it was merely offered to.
const perfLeadBelongsToVendor = (l, vendorId) =>
  String(l.assignedProfessional?.professionalId || "") === String(vendorId);

exports.getVendorPerformanceMetricsDeepCleaning = async (req, res) => {
  try {
    const { vendorId, lat, long, timeframe } = req.params;

    if (!vendorId || !lat || !long || !timeframe) {
      return res.status(400).json({
        message: "Vendor ID, Latitude, Longitude, and Timeframe are required",
      });
    }

    // -------------------------------
    //  BASE GEO + CATEGORY FILTER
    // -------------------------------
    const baseQuery = {
      "address.location": {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(long), parseFloat(lat)],
          },
          $maxDistance: 5000, // 5km radius
        },
      },
      "service.category": "Deep Cleaning",
      isEnquiry: false,
    };

    // -------------------------------
    //  TIMEFRAME FILTER
    // -------------------------------
    let query = { ...baseQuery };

    // ✅ Month filter applies to bookings
    if (timeframe === "month") {
      const startOfMonth = moment().startOf("month").toDate();
      query.createdDate = { $gte: startOfMonth };
    }

    // -------------------------------
    //  AVERAGE RATING + STRIKES
    // -------------------------------
    let ratingMatch = { vendorId: new mongoose.Types.ObjectId(vendorId) };

    // (keep your existing behavior: ratings are month-filtered only if needed)
    if (timeframe === "month") {
      const startOfMonth = moment().startOf("month").toDate();
      ratingMatch.createdAt = { $gte: startOfMonth };
    }

    let ratingPipeline = [
      { $match: ratingMatch },
      { $sort: { createdAt: -1 } },
    ];

    if (timeframe === "last") {
      ratingPipeline.push({ $limit: 50 }); // last 50 ratings
    }

    ratingPipeline.push({
      $group: {
        _id: null,
        totalRatings: { $sum: 1 },
        sumRatings: { $sum: "$rating" },
        strikes: {
          $sum: { $cond: [{ $lte: ["$rating", 2] }, 1, 0] },
        },
      },
    });

    const ratingStats = await VendorRating.aggregate(ratingPipeline);

    let averageRating = 0;
    let totalRatings = 0;
    let strikes = 0;

    if (ratingStats.length > 0 && ratingStats[0].totalRatings > 0) {
      totalRatings = ratingStats[0].totalRatings;
      averageRating = ratingStats[0].sumRatings / ratingStats[0].totalRatings;
      strikes = ratingStats[0].strikes || 0;
    }

    // -------------------------------
    //  DATASET PER TIMEFRAME (spec)
    //    "last"  -> the vendor's 50 most-recent leads (ignore all dates)
    //    "month" -> the vendor's leads, each metric filtered by its OWN
    //               timestamp within the current month
    // -------------------------------
    const nearby = await UserBooking.find(baseQuery)
      .sort({ createdDate: -1 })
      .limit(1000)
      .exec();
    // #6/#7 — only this vendor's OWN leads (ones they were assigned/accepted),
    // not every lead they were merely invited to. This de-duplicates broadcast
    // leads and makes Avg GSV / On-Time / Cancellation vendor-specific.
    const vendorLeads = nearby.filter((l) =>
      perfLeadBelongsToVendor(l, vendorId),
    );

    const isLast = timeframe === "last";
    const monthStart = moment().startOf("month").valueOf();
    const monthEnd = moment().endOf("month").valueOf();

    // Total-leads denominator: last -> 50 most recent; month -> created this month.
    const batch = isLast
      ? vendorLeads.slice(0, 50)
      : vendorLeads.filter((l) =>
          perfInMonth(perfCreatedAt(l), monthStart, monthEnd),
        );
    const totalLeads = batch.length;

    // In "last" mode count within the 50-batch; in "month" mode count across the
    // vendor's leads filtered by each metric's own timestamp.
    const metricList = (condFn, tsFn) =>
      isLast
        ? batch.filter(condFn)
        : vendorLeads.filter(
            (l) => condFn(l) && perfInMonth(tsFn(l), monthStart, monthEnd),
          );

    // #7 Avg GSV — hired projects, finalTotal (new total on scope change).
    const hiredArr = metricList(perfIsHired, perfHiredAt);
    const averageGsv = hiredArr.length
      ? hiredArr.reduce((s, l) => s + perfProjectTotal(l), 0) / hiredArr.length
      : 0;

    // #8a On-Time % — on-time jobs / jobs started (start_job_time).
    const startedArr = metricList(
      (l) => perfOnTimeStatus(l) !== null,
      perfSurveyAt,
    );
    const onTimeLeads = startedArr.filter(
      (l) => perfOnTimeStatus(l) === true,
    ).length;
    const onTimeStartedRate = startedArr.length
      ? (onTimeLeads / startedArr.length) * 100
      : 0;

    // #8b Cancellation % — cancelled status / total leads.
    const cancelledArr = metricList(
      (l) => PERF_CANCELLED.has(l.bookingDetails?.status),
      perfCreatedAt,
    );
    const cancelledLeads = cancelledArr.length;
    const cancellationRate = totalLeads
      ? (cancelledLeads / totalLeads) * 100
      : 0;

    return res.status(200).json({
      // On-Time % replaces the old Response %. responseRate is kept pointing at
      // On-Time % for backward-compatibility with the existing vendor-app UI.
      onTimeStartedRate: parseFloat(onTimeStartedRate.toFixed(2)),
      onTimeLeads,
      startedLeads: startedArr.length,
      responseRate: parseFloat(onTimeStartedRate.toFixed(2)),
      cancellationRate: parseFloat(cancellationRate.toFixed(2)),
      averageGsv: parseFloat(averageGsv.toFixed(2)),
      totalLeads,
      hiredLeads: hiredArr.length,
      cancelledLeads,
      timeframe,
      averageRating: parseFloat(averageRating.toFixed(2)),
      totalRatings,
      strikes,
    });
  } catch (error) {
    console.error("Error calculating vendor performance metrics:", error);
    return res.status(500).json({
      message: "Server error calculating performance",
      error: error.message,
    });
  }
};

// house painting performance metrics
exports.getVendorPerformanceMetricsHousePainting = async (req, res) => {
  try {
    const { vendorId, lat, long, timeframe } = req.params;

    if (!vendorId || !lat || !long || !timeframe) {
      return res.status(400).json({
        message: "Vendor ID, Latitude, Longitude, and Timeframe are required",
      });
    }

    const baseQuery = {
      "address.location": {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(long), parseFloat(lat)],
          },
          $maxDistance: 5000,
        },
      },
      "service.category": "House Painting",
      isEnquiry: false,
    };

    let query = { ...baseQuery };

    // ---------------- Ratings ----------------
    let ratingMatch = { vendorId: new mongoose.Types.ObjectId(vendorId) };

    if (timeframe === "month") {
      const startOfMonth = moment().startOf("month").toDate();
      ratingMatch.createdAt = { $gte: startOfMonth };
      query.createdDate = { $gte: startOfMonth };
    }

    let ratingPipeline = [
      { $match: ratingMatch },
      { $sort: { createdAt: -1 } },
    ];

    // as per your existing behavior
    if (timeframe === "last") ratingPipeline.push({ $limit: 50 });

    ratingPipeline.push({
      $group: {
        _id: null,
        totalRatings: { $sum: 1 },
        sumRatings: { $sum: "$rating" },
        strikes: { $sum: { $cond: [{ $lte: ["$rating", 2] }, 1, 0] } },
      },
    });

    const ratingStats = await VendorRating.aggregate(ratingPipeline);

    let averageRating = 0;
    let totalRatings = 0;
    let strikes = 0;

    if (ratingStats.length > 0 && ratingStats[0].totalRatings > 0) {
      totalRatings = ratingStats[0].totalRatings;
      averageRating = ratingStats[0].sumRatings / ratingStats[0].totalRatings;
      strikes = ratingStats[0].strikes || 0;
    }

    // ---------------- Dataset per timeframe (spec) ----------------
    //   "last"  -> the vendor's 50 most-recent leads (ignore all dates)
    //   "month" -> the vendor's leads, each metric filtered by its OWN
    //              timestamp within the current month
    const nearby = await UserBooking.find(baseQuery)
      .sort({ createdDate: -1 })
      .limit(1000)
      .exec();
    // #2 — only this vendor's OWN (assigned/accepted) leads, so a broadcast lead
    // counts for exactly one vendor and Survey/Hiring/Avg GSV are vendor-specific.
    const vendorLeads = nearby.filter((l) =>
      perfLeadBelongsToVendor(l, vendorId),
    );

    const isLast = timeframe === "last";
    const monthStart = moment().startOf("month").valueOf();
    const monthEnd = moment().endOf("month").valueOf();

    // Total-leads denominator: last -> 50 most recent; month -> created this month.
    const batch = isLast
      ? vendorLeads.slice(0, 50)
      : vendorLeads.filter((l) =>
          perfInMonth(perfCreatedAt(l), monthStart, monthEnd),
        );
    const totalLeads = batch.length;

    const metricList = (condFn, tsFn) =>
      isLast
        ? batch.filter(condFn)
        : vendorLeads.filter(
            (l) => condFn(l) && perfInMonth(tsFn(l), monthStart, monthEnd),
          );

    // #4 Survey % — surveys (survey_start_time) / total leads.
    const surveyLeads = metricList(
      (l) => !!perfSurveyAt(l),
      perfSurveyAt,
    ).length;
    const surveyRate = totalLeads ? (surveyLeads / totalLeads) * 100 : 0;

    // #5 Hiring % — hirings (booking_payment_received) / total leads.
    const hiredArr = metricList(perfIsHired, perfHiredAt);
    const hiredLeads = hiredArr.length;
    const hiringRate = totalLeads ? (hiredLeads / totalLeads) * 100 : 0;

    // #3 Avg GSV — hired projects, finalTotal (new total on scope change),
    // excluding site-visit charges (finalTotal already excludes them).
    const averageGsv = hiredArr.length
      ? hiredArr.reduce((s, l) => s + perfProjectTotal(l), 0) / hiredArr.length
      : 0;

    return res.status(200).json({
      surveyRate: parseFloat(surveyRate.toFixed(2)),
      hiringRate: parseFloat(hiringRate.toFixed(2)),
      averageGsv: parseFloat(averageGsv.toFixed(2)),
      totalLeads,
      surveyLeads,
      hiredLeads,
      timeframe,
      averageRating: parseFloat(averageRating.toFixed(2)),
      totalRatings,
      strikes,
    });
  } catch (error) {
    console.error("Error calculating house painters vendor metrics:", error);
    return res
      .status(500)
      .json({ message: "Server error calculating performance" });
  }
};

// calculating GSV with total lead not hired. -- wrong

// exports.getVendorPerformanceMetricsHousePainting = async (req, res) => {
//   try {
//     const { vendorId, lat, long, timeframe } = req.params;

//     if (!vendorId || !lat || !long || !timeframe) {
//       return res.status(400).json({
//         message: "Vendor ID, Latitude, Longitude, and Timeframe are required",
//       });
//     }

//     // Geo, category, enquiry filter
//     const baseQuery = {
//       "address.location": {
//         $near: {
//           $geometry: {
//             type: "Point",
//             coordinates: [parseFloat(long), parseFloat(lat)],
//           },
//           $maxDistance: 5000,
//         },
//       },
//       "service.category": "House Painting",
//       isEnquiry: false,
//     };
//     let query = { ...baseQuery };

//     // .................Average Rating..........star
//     let ratingMatch = { vendorId: new mongoose.Types.ObjectId(vendorId) };

//     // timeframe filter for ratings
//     if (timeframe === "month") {
//       const startOfMonth = moment().startOf("month").toDate();
//       ratingMatch.createdAt = { $gte: startOfMonth };
//     }

//     // pipeline for "month" (all ratings in month) or "last" (last 50 ratings)
//     let ratingPipeline = [
//       { $match: ratingMatch },
//       { $sort: { createdAt: -1 } },
//     ];

//     if (timeframe === "last") {
//       ratingPipeline.push({ $limit: 50 }); // last 50 ratings
//     }

//     // then group to compute average and countx`
//     ratingPipeline.push({
//       $group: {
//         _id: null,
//         totalRatings: { $sum: 1 },
//         sumRatings: { $sum: "$rating" },
//         // NEW: strikes count (1-star or 2-star)
//         strikes: {
//           $sum: {
//             $cond: [{ $lte: ["$rating", 2] }, 1, 0],
//           },
//         },
//       },
//     });

//     const ratingStats = await VendorRating.aggregate(ratingPipeline);

//     let averageRating = 0;
//     let totalRatings = 0;
//     let strikes = 0;

//     if (ratingStats.length > 0 && ratingStats[0].totalRatings > 0) {
//       totalRatings = ratingStats[0].totalRatings;
//       averageRating = ratingStats[0].sumRatings / ratingStats[0].totalRatings;
//       strikes = ratingStats[0].strikes || 0;
//     }

//     // .................................
//     // Month filter
//     if (timeframe === "month") {
//       const startOfMonth = moment().startOf("month").toDate();
//       query.createdDate = { $gte: startOfMonth };
//     }

//     let bookingsQuery = UserBooking.find(query);
//     if (timeframe === "last") {
//       bookingsQuery = bookingsQuery.sort({ createdDate: -1 }).limit(50);
//     }
//     const bookings = await bookingsQuery.exec();

//     // Metrics
//     let totalLeads = bookings.length;
//     let surveyLeads = 0;
//     let hiredLeads = 0;
//     let totalGsv = 0;

//     if (totalLeads === 0) {
//       return res.status(200).json({
//         surveyRate: 0,
//         hiringRate: 0,
//         averageGsv: 0,
//         totalLeads: 0,
//         surveyLeads: 0,
//         hiredLeads: 0,
//         timeframe,
//         // new fields
//         averageRating: 0,
//         totalRatings: 0,
//         strikes: 0,
//       });
//     }

//     for (const booking of bookings) {
//       // Only count leads for THIS vendor (use invitedVendors or assignedProfessional)
//       const invited = (booking.invitedVendors || []).find(
//         (v) => String(v.professionalId) === String(vendorId),
//       );
//       if (!invited) continue;

//       // ------ SURVEY LOGIC ------
//       // "vendor has actually started the job"
//       if (
//         booking.bookingDetails &&
//         (booking.bookingDetails.status === "Project Ongoing" || // actively started
//           booking.bookingDetails.status === "Survey Ongoing" || // survey started
//           (booking.assignedProfessional &&
//             booking.assignedProfessional.startedDate))
//       ) {
//         surveyLeads++;
//       }

//       // ------ HIRING LOGIC ------
//       // "customer paid, project confirmed"
//       if (
//         booking.bookingDetails &&
//         (booking.bookingDetails.status === "Hired" || // status marks hired
//           booking.bookingDetails.status === "Project Ongoing" || // project in progress
//           (booking.bookingDetails.firstPayment &&
//             booking.bookingDetails.firstPayment.status === "paid")) // milestone paid
//       ) {
//         hiredLeads++;
//       }

//       // ------ GSV LOGIC ------
//       // Use finalTotal (the actual job value)
//       totalGsv += booking.bookingDetails
//         ? booking.bookingDetails.finalTotal || 0
//         : 0;
//     }

//     // KPIs
//     const surveyRate = totalLeads > 0 ? (surveyLeads / totalLeads) * 100 : 0;
//     const hiringRate = totalLeads > 0 ? (hiredLeads / totalLeads) * 100 : 0;
//     const averageGsv = totalLeads > 0 ? totalGsv / totalLeads : 0;

//     res.status(200).json({
//       surveyRate: parseFloat(surveyRate.toFixed(2)),
//       hiringRate: parseFloat(hiringRate.toFixed(2)),
//       averageGsv: parseFloat(averageGsv.toFixed(2)),
//       totalLeads,
//       surveyLeads,
//       hiredLeads,
//       timeframe,
//       // ava.rating..
//       averageRating: parseFloat(averageRating.toFixed(2)),
//       totalRatings,
//       strikes, // total 1★ + 2★ ratings in the selected timeframe
//     });
//   } catch (error) {
//     console.error("Error calculating house painters vendor metrics:", error);
//     res.status(500).json({ message: "Server error calculating performance" });
//   }
// };

// Helper function to calculate ratings for a vendor

// deep cleaning performance metrics
// exports.getVendorPerformanceMetricsDeepCleaning = async (req, res) => {
//   try {
//     const { vendorId, lat, long, timeframe } = req.params;

//     if (!vendorId || !lat || !long || !timeframe) {
//       return res.status(400).json({
//         message: "Vendor ID, Latitude, Longitude, and Timeframe are required",
//       });
//     }

//     const baseQuery = {
//       "address.location": {
//         $near: {
//           $geometry: {
//             type: "Point",
//             coordinates: [parseFloat(long), parseFloat(lat)], //(within 5km).
//           },
//           $maxDistance: 5000,
//         },
//       },
//       "service.category": "Deep Cleaning",
//       isEnquiry: false,
//     };

//     let query = { ...baseQuery };
//     //["month", filter for bookings created in the current month, last 50 leads sorted by most recent]
//     if (timeframe === "month") {
//       const startOfMonth = moment().startOf("month").toDate();
//       query.createdDate = { $gte: startOfMonth };
//     }

//     let bookingsQuery = UserBooking.find(query);

//     if (timeframe === "last") {
//       bookingsQuery = bookingsQuery.sort({ createdDate: -1 }).limit(50);
//     }

//     const bookings = await bookingsQuery.exec();
//     let totalLeads = bookings.length; // count ALL geo-filtered leads shown to vendor
//     let respondedLeads = 0;
//     let cancelledLeads = 0;
//     let totalGsv = 0;

//     // .Runs the Mongo query for filtered bookings.
//     // .If none found, responds with zeros for all metrics.
//     if (!bookings.length) {
//       return res.status(200).json({
//         responseRate: 0,
//         cancellationRate: 0,
//         averageGsv: 0,
//         totalLeads: 0,
//         respondedLeads: 0,
//         cancelledLeads: 0,
//         timeframe: timeframe,
//       });
//     }

//     for (const booking of bookings) {
//       // GSV of every lead (not just responded)
//       const bookingGsv = (booking.service || []).reduce(
//         (sum, s) => sum + (s.price || 0) * (s.quantity || 0),
//         0
//       );
//       totalGsv += bookingGsv;

//       const vendorInvitation = (booking.invitedVendors || []).find(
//         (v) => String(v.professionalId) === String(vendorId)
//       );
//       if (!vendorInvitation) continue;

//       // considered "responded" = accepted (or your special “customer_cancelled” flag)
//       if (
//         vendorInvitation.responseStatus === "accepted" ||
//         vendorInvitation.responseStatus === "customer_cancelled"
//       ) {
//         respondedLeads += 1;
//       }

//       // “cancelled within 3 hours” logic
//       if (
//         vendorInvitation.responseStatus === "customer_cancelled" &&
//         vendorInvitation.cancelledAt &&
//         vendorInvitation.cancelledBy === "internal"
//       ) {
//         const bookedSlot = moment(
//           `${booking.selectedSlot.slotDate} ${booking.selectedSlot.slotTime}`,
//           "YYYY-MM-DD hh:mm A"
//         );
//         const hoursDiff = Math.abs(
//           bookedSlot.diff(moment(vendorInvitation.cancelledAt), "hours", true)
//         );
//         if (hoursDiff <= 3) cancelledLeads += 1;
//       }
//     }

//     const responseRate =
//       totalLeads > 0 ? (respondedLeads / totalLeads) * 100 : 0;

//     const cancellationRate =
//       respondedLeads > 0 ? (cancelledLeads / respondedLeads) * 100 : 0;

//     const averageGsv = totalLeads > 0 ? totalGsv / totalLeads : 0;

//     res.status(200).json({
//       responseRate: parseFloat(responseRate.toFixed(2)),
//       cancellationRate: parseFloat(cancellationRate.toFixed(2)),
//       averageGsv: parseFloat(averageGsv.toFixed(2)),
//       totalLeads,
//       respondedLeads,
//       cancelledLeads,
//       timeframe: timeframe,
//     });
//   } catch (error) {
//     console.error("Error calculating vendor performance metrics:", error);
//     res.status(500).json({ message: "Server error calculating performance" });
//   }
// };

const calculateVendorRatings = async (vendorId, timeframe) => {
  let ratingMatch = { vendorId: new mongoose.Types.ObjectId(vendorId) };

  // Add timeframe filter for ratings
  if (timeframe === "month") {
    const startOfMonth = moment().startOf("month").toDate();
    ratingMatch.createdAt = { $gte: startOfMonth };
  }

  let ratingPipeline = [{ $match: ratingMatch }, { $sort: { createdAt: -1 } }];

  if (timeframe === "last") {
    ratingPipeline.push({ $limit: 50 });
  }

  ratingPipeline.push({
    $group: {
      _id: null,
      totalRatings: { $sum: 1 },
      sumRatings: { $sum: "$rating" },
      strikes: {
        $sum: {
          $cond: [{ $lte: ["$rating", 2] }, 1, 0],
        },
      },
    },
  });

  const ratingStats = await VendorRating.aggregate(ratingPipeline);

  let averageRating = 0;
  let totalRatings = 0;
  let strikes = 0;

  if (ratingStats.length > 0 && ratingStats[0].totalRatings > 0) {
    totalRatings = ratingStats[0].totalRatings;
    averageRating = ratingStats[0].sumRatings / ratingStats[0].totalRatings;
    strikes = ratingStats[0].strikes || 0;
  }

  return { averageRating, totalRatings, strikes };
};

exports.getOverallPerformance = async (req, res) => {
  try {
    const { city = "All", period = "all" } = req.query;

    /* -----------------------------------------------------------------
       PERFORMANCE DASHBOARD — rewritten to the spec.
       Key principles:
         - Each metric is filtered by its OWN trigger timestamp within the
           selected month (NOT one global createdDate filter).
         - Denominators follow the spec: Survey%/Hiring%/Cancellation% use
           TOTAL LEADS; On-Time% uses JOBS STARTED (not total leads).
         - Avg GSV = sum(project total of HIRED projects) / count(hired),
           using finalTotal (which already excludes site-visit charges and is
           overwritten with the NEW total when a scope change is approved).
         - The bottom Vendor table ignores the time filter and uses each
           vendor's last 50 leads (honouring only the city filter).
    ----------------------------------------------------------------- */

    // ---- month window (null = "all" => no time filter) ----
    let monthStart = null;
    let monthEnd = null;
    if (period === "this_month") {
      monthStart = moment().startOf("month").toDate();
      monthEnd = moment().endOf("month").toDate();
    } else if (period === "last_month") {
      monthStart = moment().subtract(1, "month").startOf("month").toDate();
      monthEnd = moment().subtract(1, "month").endOf("month").toDate();
    }
    const inMonth = (d) => {
      if (!monthStart) return true; // "all"
      if (!d) return false;
      const t = new Date(d).getTime();
      return (
        Number.isFinite(t) &&
        t >= monthStart.getTime() &&
        t <= monthEnd.getTime()
      );
    };

    // ---- #1 City filter: case-INSENSITIVE exact match (the old exact,
    // case-sensitive match on address.city is why the city filter "did not
    // work" when the stored casing/spacing differed). ----
    const cityFilter = {};
    if (city && city !== "All") {
      const esc = String(city).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cityFilter["address.city"] = { $regex: new RegExp(`^${esc}$`, "i") };
    }

    // Fetch ALL non-enquiry leads for the city. No date filter here — each
    // metric applies its own timestamp window below.
    const leads = await UserBooking.find({ ...cityFilter, isEnquiry: false });

    const normalize = (v) => (v ?? "").toString().trim().toLowerCase();
    const isHP = (lead) =>
      lead.service?.some((s) => normalize(s.category) === "house painting");
    const isDC = (lead) =>
      lead.service?.some((s) => normalize(s.category) === "deep cleaning");

    const hpLeads = leads.filter(isHP);
    const dcLeads = leads.filter(isDC);

    /* ---- shared field accessors (exact schema paths per spec) ---- */
    const CANCELLED = new Set([
      "Customer Cancelled",
      "Admin Cancelled",
      "Cancelled",
      "Cancelled Rescheduled",
      "Customer Unreachable",
      "Customer Denied",
    ]);
    // Project total EXCLUDING site visit. finalTotal already excludes the
    // site-visit charge and is overwritten with the approved new total on a
    // scope change — so it is both the "new total" and site-visit-free.
    const projectTotal = (l) => Number(l.bookingDetails?.finalTotal || 0);
    // booking_payment_received_datetime (HP hiring payment / DC first payment)
    const hiredAt = (l) =>
      l.assignedProfessional?.hiring?.hiredDate ||
      l.bookingDetails?.firstPayment?.paidAt ||
      null;
    const isHired = (l) => {
      const s = normalize(l.bookingDetails?.status);
      return (
        !!hiredAt(l) ||
        l.bookingDetails?.firstPayment?.status === "paid" ||
        [
          "hired",
          "project ongoing",
          "waiting for final payment",
          "project completed",
          "job ongoing",
          "job completed",
        ].includes(s)
      );
    };
    const surveyAt = (l) => l.assignedProfessional?.startedDate || null; // survey_start_time / start_job_time (DC)
    const createdAt = (l) => l.createdDate || l.createdAt || null; // booking_datetime
    const finalPaid = (l) =>
      l.bookingDetails?.finalPayment?.status === "paid"; // DC "Project Completed"
    // On-Time: start_job_time <= slot + 30 min grace. null => job not started.
    const onTimeStatus = (l) => {
      const sd = l.selectedSlot?.slotDate;
      const st = l.selectedSlot?.slotTime;
      const started = l.assignedProfessional?.startedDate;
      const startedT = l.assignedProfessional?.startedTime;
      if (!started || !sd || !st) return null;
      const slotM = moment(`${sd} ${st}`, "YYYY-MM-DD hh:mm A");
      const startM = startedT
        ? moment(
            `${moment(started).format("YYYY-MM-DD")} ${startedT}`,
            "YYYY-MM-DD hh:mm A",
          )
        : moment(started);
      if (!slotM.isValid() || !startM.isValid()) return null;
      return startM.diff(slotM, "minutes") <= 30;
    };
    const respondedFor = (l, type) =>
      type === "hp"
        ? !!l.assignedProfessional?.acceptedDate
        : l.invitedVendors?.[0]?.responseStatus === "accepted";

    // ===================== CARD METRICS (admin, time-based) =====================
    // Total leads = leads created (booking_datetime) in the selected month.
    const hpLeadsMonth = hpLeads.filter((l) => inMonth(createdAt(l)));
    const dcLeadsMonth = dcLeads.filter((l) => inMonth(createdAt(l)));

    // #3 HP Avg GSV — hired projects whose booking-payment-received is in month.
    const hpHiredMonth = hpLeads.filter(
      (l) => isHired(l) && inMonth(hiredAt(l)),
    );
    const hpAvgGsv = hpHiredMonth.length
      ? hpHiredMonth.reduce((s, l) => s + projectTotal(l), 0) /
        hpHiredMonth.length
      : 0;

    // #4 HP Survey % — surveys (survey_start_time in month) / total leads in month.
    const hpSurveyCount = hpLeads.filter(
      (l) => surveyAt(l) && inMonth(surveyAt(l)),
    ).length;
    const hpSurveyPct = hpLeadsMonth.length
      ? (hpSurveyCount / hpLeadsMonth.length) * 100
      : 0;

    // #5 HP Hiring % — hirings (booking-payment-received in month) / total leads.
    const hpHiringPct = hpLeadsMonth.length
      ? (hpHiredMonth.length / hpLeadsMonth.length) * 100
      : 0;

    // #7 DC Avg GSV — hired projects, finalTotal (new total on scope change).
    const dcHiredMonth = dcLeads.filter(
      (l) => isHired(l) && inMonth(hiredAt(l)),
    );
    const dcAvgGsv = dcHiredMonth.length
      ? dcHiredMonth.reduce((s, l) => s + projectTotal(l), 0) /
        dcHiredMonth.length
      : 0;

    // #8a DC On-Time % — on-time jobs / jobs started (start_job_time in month).
    const dcStartedMonth = dcLeads.filter(
      (l) => onTimeStatus(l) !== null && inMonth(surveyAt(l)),
    );
    const dcOnTimeStarted = dcStartedMonth.filter(
      (l) => onTimeStatus(l) === true,
    ).length;
    const dcOnTimePct = dcStartedMonth.length
      ? (dcOnTimeStarted / dcStartedMonth.length) * 100
      : 0;

    // #8b DC Cancellation % — cancelled status / total leads in month.
    const dcCancelledCount = dcLeadsMonth.filter((l) =>
      CANCELLED.has(l.bookingDetails?.status),
    ).length;
    const dcCancelPct = dcLeadsMonth.length
      ? (dcCancelledCount / dcLeadsMonth.length) * 100
      : 0;

    // ---- category ratings (aggregate each vendor's ratings once) ----
    const aggregateCategoryRatings = async (arr, getVendorId) => {
      const seen = new Map();
      for (const l of arr) {
        const vid = getVendorId(l);
        if (vid && !seen.has(String(vid))) {
          const r = await calculateVendorRatings(
            vid,
            period === "this_month" ? "month" : "last",
          );
          seen.set(String(vid), r);
        }
      }
      let sum = 0;
      let count = 0;
      let strikes = 0;
      seen.forEach((r) => {
        sum += (r.averageRating || 0) * (r.totalRatings || 0);
        count += r.totalRatings || 0;
        strikes += r.strikes || 0;
      });
      return {
        averageRating: count > 0 ? sum / count : 0,
        totalRatings: count,
        strikes,
      };
    };
    const hpRating = await aggregateCategoryRatings(
      hpLeadsMonth,
      (l) => l.assignedProfessional?.professionalId,
    );
    const dcRating = await aggregateCategoryRatings(
      dcLeadsMonth,
      (l) => l.assignedProfessional?.professionalId,
    );
    const hpAverageRating = hpRating.averageRating;
    const hpTotalRatingsCount = hpRating.totalRatings;
    const hpTotalStrikes = hpRating.strikes;
    const dcAverageRating = dcRating.averageRating;
    const dcTotalRatingsCount = dcRating.totalRatings;
    const dcTotalStrikes = dcRating.strikes;

    /* -----------------------------------------------------------------
        #9 VENDOR PERFORMANCE TABLE (bottom of admin panel)
        Always based on each vendor's LAST 50 leads, ignoring the time
        filter, but honouring the city filter (already applied to `leads`).
        Survey/Hiring/Cancellation denominators = total leads in the 50-batch;
        On-Time denominator = jobs started; DC "Project Completed" = final
        payment received.
    ----------------------------------------------------------------- */
    const buildVendorTable = async (arr, type) => {
      // #9 — group every (city-filtered, all-time) lead by the vendor who
      // actually took it (the assigned professional), for BOTH HP and DC. The
      // old code grouped DC leads under invitedVendors[0] — an arbitrary invited
      // vendor — so a broadcast lead was attributed to the wrong vendor and
      // counted once instead of per responder. Grouping by assignedProfessional
      // de-duplicates (one vendor per lead) and makes every metric below
      // vendor-specific, identical to the vendor-app logic.
      const byVendor = new Map();
      for (const l of arr) {
        const prof = l.assignedProfessional;
        if (!prof?.professionalId) continue;
        const vid = String(prof.professionalId);
        const name = prof.name;
        if (!byVendor.has(vid)) byVendor.set(vid, { name, leads: [] });
        byVendor.get(vid).leads.push(l);
      }

      const out = [];
      for (const [vid, info] of byVendor) {
        // last 50 leads for this vendor (most recently created first)
        const batch = info.leads
          .slice()
          .sort((a, b) => new Date(createdAt(b)) - new Date(createdAt(a)))
          .slice(0, 50);
        const total = batch.length;

        let responded = 0;
        let survey = 0;
        let hired = 0;
        let started = 0;
        let onTimeStarted = 0;
        let cancelled = 0;
        let completed = 0;
        let gsv = 0;
        let hiredGsv = 0; // Pending points #6 — GSV of hired leads only
        for (const l of batch) {
          // Every lead here is one this vendor took (assigned), so it is by
          // definition responded-to.
          responded++;
          if (surveyAt(l)) survey++;
          if (isHired(l)) {
            hired++;
            hiredGsv += projectTotal(l);
          }
          const ot = onTimeStatus(l);
          if (ot !== null) {
            started++;
            if (ot === true) onTimeStarted++;
          }
          if (CANCELLED.has(l.bookingDetails?.status)) cancelled++;
          if (finalPaid(l)) completed++;
          gsv += projectTotal(l);
        }

        // #9 — vendor table ignores the time filter, so ratings use "last".
        const ratings = await calculateVendorRatings(vid, "last");
        const pct = (num, den) =>
          den ? parseFloat(((num / den) * 100).toFixed(2)) : 0;

        out.push({
          vendorId: vid,
          name: info.name || "Unknown",
          totalLeads: total,
          responded,
          survey,
          hired,
          cancelled,
          onTimeStarted,
          started,
          completed, // DC projects completed (final payment received)
          gsv: parseFloat(gsv.toFixed(2)),
          // Pending points #6 — Avg GSV = total GSV of hired projects ÷ number
          // of hirings (the table showed the plain sum over all leads).
          hiredGsv: parseFloat(hiredGsv.toFixed(2)),
          avgGsv: hired ? parseFloat((hiredGsv / hired).toFixed(2)) : 0,
          responseRate: pct(responded, total),
          surveyRate: pct(survey, total), // denominator = total leads (spec)
          hiringRate: pct(hired, total),
          cancellationRate: pct(cancelled, total),
          onTimeStartedRate: pct(onTimeStarted, started), // denom = jobs started
          completedRate: pct(completed, total), // DC completion %
          avgRating:
            ratings.totalRatings > 0
              ? parseFloat(ratings.averageRating.toFixed(2))
              : 0,
          strikes: ratings.strikes || 0,
        });
      }
      return out;
    };

    const hpVendorStats = await buildVendorTable(hpLeads, "hp");
    const dcVendorStats = await buildVendorTable(dcLeads, "dc");

    /* -----------------------------
        SEND RESPONSE
    ----------------------------- */
    return res.status(200).json({
      housePainting: {
        totalLeads: hpLeadsMonth.length,
        surveyPercentage: parseFloat(hpSurveyPct.toFixed(2)),
        hiringPercentage: parseFloat(hpHiringPct.toFixed(2)),
        averageGsv: parseFloat(hpAvgGsv.toFixed(2)),
        averageRating: parseFloat(hpAverageRating.toFixed(2)),
        strikes: hpTotalStrikes,
        totalRatings: hpTotalRatingsCount,
        cancellationPercentage: 0, // HP has no cancellation metric in the spec
        surveyLeads: hpSurveyCount,
        hiredLeads: hpHiredMonth.length,
      },

      deepCleaning: {
        totalLeads: dcLeadsMonth.length,
        // responsePercentage kept for backward-compatibility (not in the spec);
        // the dashboard shows On-Time % instead.
        responsePercentage: 0,
        cancellationPercentage: parseFloat(dcCancelPct.toFixed(2)),
        onTimeStartedPercentage: parseFloat(dcOnTimePct.toFixed(2)),
        onTimeStartedLeads: dcOnTimeStarted,
        startedLeads: dcStartedMonth.length,
        averageGsv: parseFloat(dcAvgGsv.toFixed(2)),
        averageRating: parseFloat(dcAverageRating.toFixed(2)),
        strikes: dcTotalStrikes,
        totalRatings: dcTotalRatingsCount,
        cancellationLeads: dcCancelledCount,
      },

      vendors: {
        housePainting: hpVendorStats,
        deepCleaning: dcVendorStats,
      },
    });
  } catch (err) {
    console.error("Performance error:", err);
    res.status(500).json({ message: "Server error" });
  }
};

exports.getBookingForNearByVendorsDeepCleaning = async (req, res) => {
  try {
    const { lat, long } = req.params;
    if (!lat || !long) {
      return res.status(400).json({ message: "Coordinates required" });
    }

    // Lead visibility rule: every vendor sees the lead list — low coins,
    // team unavailable, or low performance does NOT hide leads. Only
    // archived vendors are blocked. The respond-action (accept) is what's
    // gated on coins/perf; that gate lives in the respond endpoint.
    // The reported `isPerformanceLow` query flag is intentionally ignored
    // here for the same reason.
    const callerVendorId = String(req.query.vendorId || "").trim();
    let vendorStatus = "live";
    let isArchived = false;
    let isShadowBanned = false;

    if (callerVendorId) {
      try {
        const v = await vendorAuthSchema.findById(callerVendorId).lean();
        if (v) {
          isArchived = !!v.isArchived;
          isShadowBanned = !!v.shadowBanned;
          const activeBookings = await loadActiveHiringsForVendor(v._id);
          vendorStatus = computeVendorStatus(v, { activeBookings });
        }
      } catch (e) {
        console.error("vendor status gate (deep_cleaning) failed:", e);
        // Fall through — never let the gate hard-fail the existing flow.
      }
    }

    // #10 — a shadow-banned vendor must receive NO new leads anywhere. Fanout
    // already excludes them from invites/pushes; this also hides new leads from
    // the in-app nearby-leads feed so a banned vendor can't see/accept them.
    if (isShadowBanned) {
      return res.status(200).json({
        success: true,
        bookings: [],
        vendorStatus: "shadow_banned",
        allowed: false,
      });
    }

    if (isArchived) {
      return res.status(200).json({
        success: true,
        bookings: [],
        vendorStatus: "archived",
        allowed: false,
      });
    }

    const now = new Date();

    const todayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    )
      .toISOString()
      .slice(0, 10);

    const dayAfterTomorrow = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2),
    );
    const dayAfterTomorrowStr = dayAfterTomorrow.toISOString().slice(0, 10);

    // 1) Geo-proximity bookings — always run (low coins / team unavailable /
    //    low performance do NOT hide leads from the vendor's list).
    const nearbyBookings = await UserBooking.find({
      "address.location": {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(long), parseFloat(lat)],
          },
          $maxDistance: 10000, // 10 km
        },
      },
      isEnquiry: false,
      "service.category": "Deep Cleaning",
      "bookingDetails.status": "Pending",
      "selectedSlot.slotDate": {
        $gte: todayStart,
        $lt: dayAfterTomorrowStr,
      },
    }).sort({ createdAt: -1 });

    // 2) Admin-invited bookings — included regardless of distance AND
    //    regardless of whether the slot is in the past, so manual notify
    //    from the admin panel reliably reaches the vendor (per spec:
    //    vendor will coordinate with customer to reschedule).
    //    Lookback widened to 30 days so older past-time invites still surface.
    const invitedLookbackStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 30),
    )
      .toISOString()
      .slice(0, 10);
    const invitedBookings = callerVendorId
      ? await UserBooking.find({
          isEnquiry: false,
          "service.category": "Deep Cleaning",
          "bookingDetails.status": "Pending",
          "selectedSlot.slotDate": {
            $gte: invitedLookbackStart,
            $lt: dayAfterTomorrowStr,
          },
          "invitedVendors.professionalId": String(callerVendorId),
          // Don't show leads that were taken by someone else or that this
          // vendor already declined/superseded — only actionable ones.
          "invitedVendors": {
            $elemMatch: {
              professionalId: String(callerVendorId),
              responseStatus: { $in: ["pending"] },
            },
          },
        }).sort({ createdAt: -1 })
      : [];

    // Tag invited bookings so the post-filter can let them through even
    // when their slot time has already passed — admin manual-notify
    // shouldn't be silently dropped by a future-time gate.
    const invitedIds = new Set(invitedBookings.map((b) => String(b._id)));

    // Merge + dedupe by _id (geo first to preserve $near distance ordering).
    // Each booking is decorated with `notifiedByAdmin` so the vendor app's
    // low-coin+low-perf gate skips admin-invited leads — admin-notified
    // vendors must see the lead regardless of their eligibility state
    // (they still can't accept without coins; that's a separate gate).
    const seen = new Set();
    const mergedBookings = [];
    for (const b of [...nearbyBookings, ...invitedBookings]) {
      const id = String(b?._id || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const plain = typeof b.toObject === "function" ? b.toObject() : b;
      plain.notifiedByAdmin = invitedIds.has(id);
      mergedBookings.push(plain);
    }

    const nowMoment = moment();
    const filteredBookings = mergedBookings.filter((booking) => {
      const slotDateObj = booking.selectedSlot?.slotDate;
      const slotTimeStr = booking.selectedSlot?.slotTime;
      if (!slotDateObj || !slotTimeStr) return false;

      // Admin manually invited this vendor → surface the lead even if the
      // slot is already in the past, so the vendor can call the customer
      // and reschedule. Without this, manually-notified past leads would
      // show "notified" in the admin panel but never reach the vendor.
      if (invitedIds.has(String(booking._id))) return true;

      const slotDateMoment = moment(slotDateObj);
      const slotDateStr = slotDateMoment.format("YYYY-MM-DD");
      const slotDateTime = moment(
        `${slotDateStr} ${slotTimeStr}`,
        "YYYY-MM-DD hh:mm A",
      );

      // Today: keep only future-times (organic discovery only)
      if (slotDateMoment.isSame(nowMoment, "day")) {
        return slotDateTime.isAfter(nowMoment);
      }
      // Tomorrow: keep all
      if (slotDateMoment.isSame(nowMoment.clone().add(1, "day"), "day")) {
        return true;
      }
      // Should not reach here due to date range, but just in case
      return false;
    });

    // #17: drop leads whose slot the vendor is already booked for (and remove
    // the vendor from those leads' notified list).
    const visibleBookings = await filterLeadsByVendorSlotAvailability(
      callerVendorId,
      filteredBookings,
    );

    // Surface vendorStatus so the app can show recharge prompts etc., but
    // leads are returned regardless of status (only archived was blocked
    // earlier in this handler).
    const meta = callerVendorId ? { vendorStatus } : {};

    if (!visibleBookings.length) {
      return res.status(404).json({
        message: "No bookings found near this location",
        ...meta,
      });
    }

    res.status(200).json({
      bookings: visibleBookings,
      ...meta,
    });
  } catch (error) {
    console.error("Error finding nearby bookings:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// #17: Hide leads a vendor can't take because their slot is already full, and
// drop them from that lead's notified list. A lead "conflicts" when responding
// would throw the slot-overlap 409 — the SAME guard the respond endpoint uses —
// so we never show a lead the vendor would be blocked from accepting. Each
// conflicting pending invite is marked "slot_full" so both the admin "Vendors
// Notified" list and the vendor's invited-leads query drop the vendor.
async function filterLeadsByVendorSlotAvailability(callerVendorId, bookings) {
  if (!callerVendorId || !Array.isArray(bookings) || !bookings.length) {
    return bookings || [];
  }
  const visible = [];
  const conflictIds = [];
  for (const booking of bookings) {
    const slotDate = booking?.selectedSlot?.slotDate;
    const slotTime = booking?.selectedSlot?.slotTime;
    const durationMinutes = computeBookingDuration(booking);
    let conflict = false;
    if (slotDate && slotTime && durationMinutes) {
      try {
        await validateVendorSlotAvailable({
          vendorId: callerVendorId,
          date: slotDate,
          slotTime,
          durationMinutes,
          serviceType: booking.serviceType,
          excludeBookingId: String(booking._id),
        });
      } catch (e) {
        if (e?.status === 409) conflict = true;
      }
    }
    if (conflict) conflictIds.push(String(booking._id));
    else visible.push(booking);
  }
  if (conflictIds.length) {
    try {
      await UserBooking.updateMany(
        { _id: { $in: conflictIds } },
        { $set: { "invitedVendors.$[iv].responseStatus": "slot_full" } },
        {
          arrayFilters: [
            {
              "iv.professionalId": String(callerVendorId),
              "iv.responseStatus": "pending",
            },
          ],
        },
      );
    } catch (e) {
      console.error("[#17] slot_full invite mark failed:", e?.message);
    }
  }
  return visible;
}

exports.getBookingForNearByVendorsHousePainting = async (req, res) => {
  try {
    const { lat, long } = req.params;
    if (!lat || !long) {
      return res.status(400).json({ message: "Coordinates required" });
    }

    // Lead visibility rule: every vendor sees the lead list — low coins,
    // team unavailable, or low performance does NOT hide leads. Only
    // archived vendors are blocked. The respond-action (accept) is what's
    // gated on coins/perf; that gate lives in the respond endpoint.
    // The reported `isPerformanceLow` query flag is intentionally ignored
    // here for the same reason.
    const callerVendorId = String(req.query.vendorId || "").trim();
    let vendorStatus = "live";
    let isArchived = false;
    let isShadowBanned = false;

    if (callerVendorId) {
      try {
        const v = await vendorAuthSchema.findById(callerVendorId).lean();
        if (v) {
          isArchived = !!v.isArchived;
          isShadowBanned = !!v.shadowBanned;
          const activeBookings = await loadActiveHiringsForVendor(v._id);
          vendorStatus = computeVendorStatus(v, { activeBookings });
        }
      } catch (e) {
        console.error("vendor status gate (house_painting) failed:", e);
        // Fall through — never let the gate hard-fail the existing flow.
      }
    }

    // #10 — a shadow-banned vendor receives NO new leads anywhere, including
    // this in-app nearby-leads feed (fanout already excludes them from
    // invites/pushes).
    if (isShadowBanned) {
      return res.status(200).json({
        success: true,
        isPerformanceLow: false,
        bookings: [],
        vendorStatus: "shadow_banned",
        allowed: false,
      });
    }

    if (isArchived) {
      return res.status(200).json({
        success: true,
        isPerformanceLow: false,
        bookings: [],
        vendorStatus: "archived",
        allowed: false,
      });
    }

    const now = new Date();
    const todayStr = ymdLocal(now);
    const tomorrowStr = ymdLocal(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1),
    );

    // 1) Geo-proximity bookings — always run (low coins / team unavailable /
    //    low performance do NOT hide leads from the vendor's list).
    const nearbyBookings = await UserBooking.find({
      "address.location": {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [parseFloat(long), parseFloat(lat)],
          },
          $maxDistance: 10000, // meters
        },
      },
      isEnquiry: false,
      "service.category": "House Painting", // matches any array element's category
      "bookingDetails.status": "Pending",
      "selectedSlot.slotDate": { $gte: todayStr, $lte: tomorrowStr }, // today & tomorrow inclusive
    }).sort({ createdAt: -1 });

    // 2) Admin-invited bookings — included regardless of distance AND
    //    regardless of whether the slot is in the past, so manual notify
    //    from the admin panel reliably reaches the vendor (per spec:
    //    vendor will coordinate with customer to reschedule).
    //    Lookback widened to 30 days so older past-time invites still surface.
    const invitedLookbackStart = ymdLocal(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30),
    );
    const invitedBookings = callerVendorId
      ? await UserBooking.find({
          isEnquiry: false,
          "service.category": "House Painting",
          "bookingDetails.status": "Pending",
          "selectedSlot.slotDate": {
            $gte: invitedLookbackStart,
            $lte: tomorrowStr,
          },
          "invitedVendors.professionalId": String(callerVendorId),
          // Only actionable invites (not declined / superseded / etc.)
          "invitedVendors": {
            $elemMatch: {
              professionalId: String(callerVendorId),
              responseStatus: { $in: ["pending"] },
            },
          },
        }).sort({ createdAt: -1 })
      : [];

    // Tag invited bookings so the post-filter can let them through even
    // when their slot time has already passed.
    const invitedIds = new Set(invitedBookings.map((b) => String(b._id)));

    // Merge + dedupe (geo first to preserve $near ordering). Each booking
    // is decorated with `notifiedByAdmin` so the vendor app's
    // low-coin+low-perf gate skips admin-invited leads — admin-notified
    // vendors must see the lead regardless of their eligibility state.
    const seen = new Set();
    const mergedBookings = [];
    for (const b of [...nearbyBookings, ...invitedBookings]) {
      const id = String(b?._id || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const plain = typeof b.toObject === "function" ? b.toObject() : b;
      plain.notifiedByAdmin = invitedIds.has(id);
      mergedBookings.push(plain);
    }

    // Keep future times for today, keep all for tomorrow, and always
    // keep admin-invited leads regardless of time.
    const nowMoment = moment();
    const filteredBookings = mergedBookings.filter((booking) => {
      const slotDateStr = booking.selectedSlot?.slotDate; // "YYYY-MM-DD"
      const slotTimeStr = booking.selectedSlot?.slotTime; // "hh:mm AM/PM"
      if (!slotDateStr || !slotTimeStr) return false;

      // Manually-notified leads bypass the time gate so vendor can
      // call the customer to reschedule.
      if (invitedIds.has(String(booking._id))) return true;

      const slotDateMoment = moment(slotDateStr, "YYYY-MM-DD");
      const slotDateTime = moment(
        `${slotDateStr} ${slotTimeStr}`,
        "YYYY-MM-DD hh:mm A",
      );

      if (slotDateMoment.isSame(nowMoment, "day")) {
        return slotDateTime.isAfter(nowMoment); // only future times today
      }
      if (slotDateMoment.isSame(nowMoment.clone().add(1, "day"), "day")) {
        return true; // keep all tomorrow
      }
      return false;
    });

    // #17: drop leads whose slot the vendor is already booked for (and remove
    // the vendor from those leads' notified list).
    const visibleBookings = await filterLeadsByVendorSlotAvailability(
      callerVendorId,
      filteredBookings,
    );

    // Surface vendorStatus so the app can show recharge prompts etc., but
    // leads are returned regardless of status (only archived was blocked
    // earlier in this handler).
    const meta = callerVendorId ? { vendorStatus } : {};

    if (!visibleBookings.length) {
      return res.status(404).json({
        message: "No bookings found near this location",
        ...meta,
      });
    }

    res.status(200).json({
      success: true,
      isPerformanceLow: false,
      bookings: visibleBookings,
      ...meta,
    });
  } catch (error) {
    console.error("Error finding nearby bookings:", error);
    res.status(500).json({ message: "Server error" });
  }
};

exports.respondConfirmJobVendorLine = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { bookingId, status, assignedProfessional, vendorId, cancelledBy } =
      req.body;

    if (!bookingId)
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    if (!vendorId)
      return res.status(400).json({
        success: false,
        message: "vendorId (professionalId) is required",
      });

    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : 0;
    };

    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .trim();
    const normalizedStatus = norm(status);

    // ✅ only these statuses should charge coins
    // (renamed: this flags "vendor is accepting"; whether to actually deduct
    // coins is decided by computeBookingCoinPolicy — HP with siteVisitCharge=0
    // accepts but doesn't deduct.)
    const isAcceptingStatus = ["confirmed", "accepted"].includes(
      normalizedStatus,
    );

    let updatedBooking = null;

    await session.withTransaction(async () => {
      // 0) Load booking
      const booking = await UserBooking.findById(bookingId).session(session);
      if (!booking) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      // 1) Ensure invite exists (so arrayFilters always find something)
      await UserBooking.updateOne(
        {
          _id: bookingId,
          "invitedVendors.professionalId": { $ne: String(vendorId) },
        },
        {
          $addToSet: {
            invitedVendors: {
              professionalId: String(vendorId),
              invitedAt: new Date(),
              responseStatus: "pending",
              coinsDeducted: false,
            },
          },
        },
        { session },
      );

      // Re-fetch booking after ensuring invite exists (so we can read coinsDeducted reliably)
      const booking2 = await UserBooking.findById(bookingId).session(session);
      if (!booking2) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      const inviteEntry = (booking2.invitedVendors || []).find(
        (iv) => String(iv.professionalId) === String(vendorId),
      );
      const alreadyDeducted = !!inviteEntry?.coinsDeducted;

      // 2) Compute coin policy + slot guard for the accept path.
      // Policy resolves: HP+siteVisit=0 → no deduction; HP+siteVisit>0 →
      // PricingConfig.vendorCoins (unified with eligibility); DC → service sum.
      let requiredCoins = 0;
      let shouldDeductCoins = false;
      if (isAcceptingStatus) {
        const policy = await computeBookingCoinPolicy(booking2);
        requiredCoins = policy.requiredCoins;
        shouldDeductCoins = policy.shouldChargeCoins;

        // Reject only when we DO need to charge coins but the value is unset.
        // HP-with-zero-siteVisit returns shouldChargeCoins=false and is allowed
        // through with requiredCoins=0 (per spec).
        if (shouldDeductCoins && requiredCoins <= 0) {
          const err = new Error(
            "Coin deduction not configured for this booking.",
          );
          err.statusCode = 400;
          throw err;
        }

        // Slot-conflict guard runs on every accept — independent of coin
        // deduction — so two vendors can't double-book the same vendor slot
        // even when site visit is free. Inside the transaction so the read
        // joins the same MVCC snapshot as the assignedProfessional update.
        const slotDate = booking2.selectedSlot?.slotDate;
        const slotTime = booking2.selectedSlot?.slotTime;
        const durationMinutes = computeBookingDuration(booking2);
        if (slotDate && slotTime && durationMinutes) {
          try {
            await validateVendorSlotAvailable({
              vendorId,
              date: slotDate,
              slotTime,
              durationMinutes,
              serviceType: booking2.serviceType,
              excludeBookingId: bookingId,
              session,
            });
          } catch (e) {
            const err = new Error(e?.message || "Slot conflict");
            err.statusCode = e?.status || 409;
            throw err; // aborts the transaction — coins won't be deducted
          }
        }
      }

      // 3) HARD BLOCK: If accepting AND policy says deduct, ensure vendor
      // has enough coins. Skipped for HP+siteVisit=0 (shouldDeductCoins=false).
      // Atomic Mongo filter prevents race conditions across concurrent accepts.
      if (shouldDeductCoins && !alreadyDeducted) {
        const deductRes = await vendorAuthSchema.updateOne(
          { _id: vendorId, "wallet.coins": { $gte: requiredCoins } },
          { $inc: { "wallet.coins": -requiredCoins } },
          { session },
        );

        // matchedCount === 0 => either vendor not found OR insufficient coins
        if (deductRes.matchedCount === 0) {
          const vendorNow = await vendorAuthSchema
            .findById(vendorId)
            .session(session);
          const available = n(vendorNow?.wallet?.coins);

          const err = new Error(
            `Insufficient wallet coins. Required ${requiredCoins}, available ${available}.`,
          );
          err.statusCode = 400;
          throw err; // ✅ abort transaction => booking will NOT be confirmed
        }

        // Update canRespondLead after deduction
        const vendorAfter = await vendorAuthSchema
          .findById(vendorId)
          .session(session);
        const newCoins = n(vendorAfter?.wallet?.coins);

        await vendorAuthSchema.updateOne(
          { _id: vendorId },
          { $set: { "wallet.canRespondLead": newCoins > 0 } },
          { session },
        );

        // Log transaction
        await walletTransaction.create(
          [
            {
              vendorId,
              title: "Lead response",
              coin: requiredCoins,
              transactionType: "lead response",
              amount: 0,
              gst18Perc: 0,
              totalPaid: 0,
              type: "deduct",
              date: new Date(),
              metaData: {
                bookingId,
                bookingCode: booking2?.bookingDetails?.booking_id,
                serviceType: booking2?.serviceType,
              },
            },
          ],
          { session },
        );

        // Mark coins deducted on invite entry
        // (done via setOps below)
      }

      // 4) Build booking update ops
      const patch = mapStatusToInvite(status, cancelledBy); // your helper (case-sensitive)

      const setOps = {
        // ⚠️ Only update bookingDetails.status when client sends status
        ...(status ? { "bookingDetails.status": status } : {}),
        ...(assignedProfessional ? { assignedProfessional } : {}),
        "invitedVendors.$[iv].respondedAt": new Date(),
      };

      if (patch.responseStatus)
        setOps["invitedVendors.$[iv].responseStatus"] = patch.responseStatus;
      if (patch.cancelledAt)
        setOps["invitedVendors.$[iv].cancelledAt"] = patch.cancelledAt;
      if (patch.cancelledBy)
        setOps["invitedVendors.$[iv].cancelledBy"] = patch.cancelledBy;

      // If we charged coins in this call, mark deducted fields.
      // For HP+siteVisit=0, shouldDeductCoins is false → these fields stay
      // false/0 so cancellation refund logic correctly returns nothing.
      if (shouldDeductCoins && !alreadyDeducted) {
        // requiredCoins will be > 0 here (validated above)
        setOps["invitedVendors.$[iv].coinsDeducted"] = true;
        setOps["invitedVendors.$[iv].coinsDeductedAt"] = new Date();
        setOps["invitedVendors.$[iv].coinsDeductedValue"] = requiredCoins;
      }

      // 5) Apply booking update (invite status + maybe booking status)
      updatedBooking = await UserBooking.findOneAndUpdate(
        { _id: bookingId },
        { $set: setOps },
        {
          new: true,
          runValidators: true,
          session,
          arrayFilters: [{ "iv.professionalId": String(vendorId) }],
        },
      );

      if (!updatedBooking) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      // First-accept-wins: when a vendor accepts, supersede every other
      // pending invite so the lead disappears from their feeds and they
      // can't hit Accept after the fact. Same transaction → other vendors
      // can't sneak in between this and the assignedProfessional set above.
      if (isAcceptingStatus) {
        await UserBooking.updateOne(
          { _id: bookingId },
          {
            $set: {
              "invitedVendors.$[other].responseStatus": "superseded",
              "invitedVendors.$[other].respondedAt": new Date(),
            },
          },
          {
            session,
            arrayFilters: [
              {
                "other.professionalId": { $ne: String(vendorId) },
                "other.responseStatus": "pending",
              },
            ],
          },
        );
      }
    });

    // After successful commit: drop any Redis hold for this slot and
    // invalidate the slot-availability cache so the next /available-slots
    // call reflects the new booking. Best-effort — failures here don't
    // affect the booking that just succeeded.
    if (isAcceptingStatus && updatedBooking?.selectedSlot?.slotTime) {
      try {
        await consumeHold({
          vendorId,
          date: updatedBooking.selectedSlot.slotDate,
          slotTime: updatedBooking.selectedSlot.slotTime,
          holdId: req.body.holdId,
        });
      } catch (e) {
        console.warn("[respondConfirm] hold cleanup failed:", e.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: "Booking updated",
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Error updating booking:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error?.message || "Server error",
    });
  } finally {
    session.endSession();
  }
};

exports.getBookingExceptPendingAndCancelled = async (req, res) => {
  try {
    const { professionalId } = req.params;
    if (!professionalId) {
      return res.status(400).json({ message: "Professional ID is required" });
    }

    const q = {
      "assignedProfessional.professionalId": professionalId,
      // NOTE: three separate `$ne` keys collapse to the last one in JS (dup
      // object keys), so the old query only excluded "Cancelled Rescheduled"
      // and returned Pending/Cancelled too — bloating the Ongoing payload.
      // $nin excludes all three as intended.
      "bookingDetails.status": {
        $nin: ["Pending", "Cancelled", "Cancelled Rescheduled"],
      },
    };

    // Descending by date (reverse: 29, 28, 27...), then most recent created
    const leadsList = await UserBooking.find(q)
      .sort({ "selectedSlot.slotDate": -1, createdAt: -1 })
      .lean();

    return res.status(200).json({ leadsList });
  } catch (error) {
    console.error("Error finding confirmed bookings:", error);
    return res.status(500).json({ message: "Server error" });
  }
};

// exports.startJob = async (req, res) => {
//   try {
//     const { bookingId, status, assignedProfessional, otp } = req.body;

//     if (!bookingId) {
//       return res.status(400).json({ message: "bookingId is required" });
//     }
//     if (!otp) {
//       return res.status(400).json({ message: "OTP is required" });
//     }

//     // Step 1: Find the booking
//     const booking = await UserBooking.findById(bookingId);
//     if (!booking) {
//       return res.status(404).json({ message: "Booking not found" });
//     }

//     // Step 2: Compare OTP
//     const storedOtp = booking.bookingDetails?.otp;
//     if (parseInt(storedOtp) !== parseInt(otp)) {
//       return res.status(401).json({ message: "Invalid OTP" });
//     }

//     // Step 3: Prepare update fields
//     const updateFields = {};
//     if (status) updateFields["bookingDetails.status"] = status;
//     if (assignedProfessional)
//       updateFields.assignedProfessional = assignedProfessional;

//     // Step 4: Update the booking
//     const updatedBooking = await UserBooking.findByIdAndUpdate(
//       bookingId,
//       { $set: updateFields },
//       { new: true }
//     );

//     res.status(200).json({ message: "Job Started", booking: updatedBooking });
//   } catch (error) {
//     console.error("Error updating booking:", error);
//     res.status(500).json({ message: "Server error", error: error.message });
//   }
// };

exports.startJob = async (req, res) => {
  try {
    const {
      bookingId,
      startDate, // e.g., "2025-10-03"
      daysRequired = 1, // default to 1 day
      status,
      assignedProfessional,
      otp,
      teamMembers = [], // Array of { _id, name }
    } = req.body;

    // === Validation ===
    if (!bookingId) {
      return res.status(400).json({ message: "bookingId is required" });
    }
    if (!otp) {
      return res.status(400).json({ message: "OTP is required" });
    }

    // === Fetch booking ===
    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // === Validate the Booking ID ===
    // The start code is now the booking's own Booking ID (bookingDetails.
    // booking_id), sent to the customer via an approved Utility template in
    // requestStartProjectOtp — WhatsApp rejects custom codes and the login-OTP
    // template says "do not share". The customer reads the Booking ID out to
    // the on-site team, who enter it here (still sent as `otp`). Normalise and
    // accept the full ID or its trailing digits.
    const expectedCode = String(booking.bookingDetails?.booking_id || "")
      .toUpperCase()
      .replace(/[\s-]/g, "");
    const enteredCode = String(otp || "").toUpperCase().replace(/[\s-]/g, "");
    if (!expectedCode) {
      return res
        .status(400)
        .json({ message: "No Booking ID found for this booking." });
    }
    const codeMatches =
      enteredCode === expectedCode ||
      (enteredCode.length >= 4 && enteredCode === expectedCode.slice(-4));
    if (!codeMatches) {
      return res.status(401).json({ message: "Invalid Booking ID" });
    }

    // === Determine service type ===
    // Adjust this logic based on how you identify Deep Cleaning vs House Painting
    const isHousePainter = booking.service.some(
      (s) =>
        s.category?.toLowerCase().includes("paint") ||
        s.serviceName?.toLowerCase().includes("paint"),
    );

    console.log("isHousePainter", isHousePainter);

    // === One-at-a-time rule ===
    // House Painting: a vendor may have only ONE survey ongoing at a time
    // (projects can still run in parallel per team availability). Deep
    // Cleaning: only ONE job ongoing at a time.
    const oneAtATimeVendorId = String(assignedProfessional?.professionalId || "");
    if (oneAtATimeVendorId) {
      const activeStatus = isHousePainter ? "Survey Ongoing" : "Job Ongoing";
      const existingActive = await UserBooking.findOne({
        _id: { $ne: bookingId },
        "assignedProfessional.professionalId": oneAtATimeVendorId,
        "bookingDetails.status": activeStatus,
      }).lean();
      if (existingActive) {
        return res.status(409).json({
          code: "ACTIVE_JOB_IN_PROGRESS",
          message: isHousePainter
            ? "An active survey is currently in progress. Please complete or close the ongoing survey before initiating a new one."
            : "An active job is currently in progress. Please complete or close the ongoing job before initiating a new one.",
        });
      }
    }

    // === Prepare hiring data (for Deep Cleaning only) ===
    const hiringUpdate = {};
    if (!isHousePainter && teamMembers.length > 0 && startDate) {
      // Generate project dates array
      const projectDates = [];
      const startMoment = moment(startDate, "YYYY-MM-DD");
      for (let i = 0; i < daysRequired; i++) {
        projectDates.push(
          startMoment.clone().add(i, "days").format("YYYY-MM-DD"),
        );
      }

      hiringUpdate["assignedProfessional.hiring"] = {
        markedDate: new Date(),
        markedTime: moment().format("LT"),
        teamMember: teamMembers.map((m) => ({
          memberId: m._id,
          memberName: m.name,
        })),
        projectDate: projectDates,
        noOfDay: daysRequired,
        status: "active",
        autoCancelAt: moment(startDate, "YYYY-MM-DD").add(1, "days").toDate(), // optional
      };
    }

    // === Prepare full update object ===
    const updateFields = {
      "bookingDetails.status":
        status || (isHousePainter ? "Survey Ongoing" : "Job Ongoing"),

      "bookingDetails.isJobStarted": isHousePainter ? false : true,
      "bookingDetails.startProject": isHousePainter ? false : true,
      "bookingDetails.isSurveyStarted": isHousePainter ? true : false,

      "assignedProfessional.professionalId":
        assignedProfessional.professionalId,
      "assignedProfessional.name": assignedProfessional.name,
      "assignedProfessional.phone": assignedProfessional.phone,
      "assignedProfessional.acceptedDate": assignedProfessional.acceptedDate,
      "assignedProfessional.acceptedTime": assignedProfessional.acceptedTime,
      "assignedProfessional.startedDate": new Date(),
      "assignedProfessional.startedTime":
        assignedProfessional.startedTime || moment().format("LT"),
      ...hiringUpdate, // Only populated for Deep Cleaning
    };

    // === Update booking ===
    const updatedBooking = await UserBooking.findByIdAndUpdate(
      bookingId,
      { $set: updateFields },
      { new: true, runValidators: true },
    );

    return res.status(200).json({
      message: "Job started successfully",
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Error in startJob:", error);
    return res.status(500).json({
      message: "Failed to start job",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

exports.completeSurvey = async (req, res) => {
  try {
    const { bookingId, status, assignedProfessional } = req.body;

    if (!bookingId) {
      return res.status(400).json({ message: "bookingId is required" });
    }

    // Step 1: Find the booking
    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }
    // Step 2: Prepare update fields
    const updateFields = {};
    if (status) updateFields["bookingDetails.status"] = status;
    if (assignedProfessional)
      updateFields.assignedProfessional = assignedProfessional;

    // Step 3: Update the booking
    const updatedBooking = await UserBooking.findByIdAndUpdate(
      bookingId,
      { $set: updateFields },
      { new: true },
    );

    res.status(200).json({ message: "Completed", booking: updatedBooking });
  } catch (error) {
    console.error("Error updating booking:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// exports.updatePricing = async (req, res) => {
//   try {
//     const { bookingId } = req.params;
//     const { amount, scopeType, reasonForEditing, comment } = req.body;
//     // amount: number to add/reduce; scopeType: 'Added' | 'Reduced'

//     if (
//       !bookingId ||
//       amount == null ||
//       !["Added", "Reduced"].includes(scopeType)
//     ) {
//       return res.status(400).json({
//         success: false,
//         message:
//           "bookingId, amount, and scopeType (Added|Reduced) are required",
//       });
//     }

//     const booking = await UserBooking.findById(bookingId);
//     if (!booking)
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found." });

//     const d = booking.bookingDetails || (booking.bookingDetails = {});
//     const lastApproved = (d.priceChanges || [])
//       .filter((c) => String(c.state).toLowerCase() === "approved")
//       .slice(-1)[0];

//     const kind = (booking.service[0].category || "").toLowerCase();
//     const isDeepCleaning = kind.includes("clean");

//     const state =
//       d.priceApprovalState ??
//       (d.priceApprovalStatus
//         ? "approved"
//         : d.hasPriceUpdated
//         ? "pending"
//         : "approved");

//     if (d.hasPriceUpdated && String(state).toLowerCase() === "pending") {
//       return res.status(409).json({
//         success: false,
//         message:
//           "A previous price change is awaiting approval. You cannot make another edit until it is approved or rejected.",
//       });
//     }
//     const paid = Number(d.paidAmount || 0);

//     let effectiveBase;
//     if (lastApproved && Number.isFinite(lastApproved.proposedTotal)) {
//       effectiveBase = Number(lastApproved.proposedTotal);
//     } else if (isDeepCleaning) {
//       // Deep Cleaning: base is the booking package total
//       effectiveBase = Number(d.bookingAmount || 0);
//     } else {
//       // House Painting and others
//       effectiveBase = Number(
//         (Number.isFinite(d.finalTotal) && d.finalTotal > 0
//           ? d.finalTotal
//           : null) ??
//           (Number.isFinite(d.currentTotalAmount) && d.currentTotalAmount > 0
//             ? d.currentTotalAmount
//             : null) ??
//           d.bookingAmount ??
//           0
//       );
//     }

//     // 🔑 Effective base is the latest approved total; if none, use original
//     // this one checking only for house painting
//     // const effectiveBase = Number(
//     //   d.finalTotal ?? d.currentTotalAmount ?? d.bookingAmount ?? 0
//     // );

//     // now checking with both case: DC and HP
//     // With this safer version
//     // const effectiveBase = Number(
//     //   d.finalTotal && d.finalTotal > 0
//     //     ? d.finalTotal
//     //     : d.currentTotalAmount && d.currentTotalAmount > 0
//     //     ? d.currentTotalAmount
//     //     : d.bookingAmount
//     // );

//     // Signed delta (+ for Added, - for Reduced)
//     const signedDelta =
//       (scopeType === "Reduced" ? -1 : 1) * Math.abs(Number(amount));

//     const proposedTotalRaw = effectiveBase + signedDelta;

//     // Guardrails
//     if (proposedTotalRaw < paid) {
//       return res.status(400).json({
//         success: false,
//         message: `This change would make the total ₹${proposedTotalRaw}, which is less than already paid ₹${paid}. Please enter a valid amount.`,
//       });
//     }
//     if (!(proposedTotalRaw >= 0)) {
//       return res
//         .status(400)
//         .json({ success: false, message: "Proposed total would be negative." });
//     }

//     // Mark as new pending proposal
//     d.hasPriceUpdated = true;
//     d.priceApprovalState = "pending";
//     d.priceApprovalStatus = false; // legacy sync
//     d.scopeType = scopeType;
//     d.editedPrice = signedDelta; // store SIGNED delta (e.g., +500, -250)
//     d.newTotal = proposedTotalRaw; // always server-computed
//     d.priceEditedDate = new Date();
//     d.priceEditedTime = moment().format("LT");
//     d.reasonForEditing = reasonForEditing || d.reasonForEditing;
//     // d.editComment = comment || d.editComment;
//     d.approvedBy = null;
//     d.rejectedBy = null;

//     // Live preview values
//     // d.amountYetToPay = Math.max(0, d.newTotal - paid);

//     await booking.save();
//     return res.status(200).json({
//       success: true,
//       message: "Price change proposed and awaiting approval.",
//       base: effectiveBase,
//       delta: signedDelta,
//       proposedTotal: d.newTotal,
//       paidAmount: paid,
//       amountYetToPay: d.amountYetToPay,
//     });
//   } catch (error) {
//     console.error("updatePricing error:", error);
//     return res.status(500).json({
//       success: false,
//       message: "Server error while updating price.",
//       error: error.message,
//     });
//   }
// };

exports.requestPriceChange = async (req, res) => {
  const { bookingId } = req.params;
  const { adjustmentAmount, proposedTotal, reason, scopeType, requestedBy } =
    req.body;

  const booking = await UserBooking.findById(bookingId);
  if (!booking) return res.status(404).json({ error: "Booking not found" });

  const pendingChange = booking.bookingDetails.priceChanges.find(
    (c) => c.status === "pending",
  );
  if (pendingChange) {
    return res
      .status(400)
      .json({ error: "A price change is already pending approval" });
  }

  if (scopeType === "Added") {
    booking.bookingDetails.priceUpdateRequestedToUser = true;
  } else {
    booking.bookingDetails.priceUpdateRequestedToAdmin = true;
  }

  booking.bookingDetails.hasPriceUpdated = true;

  const newChange = {
    adjustmentAmount,
    proposedTotal: Number(proposedTotal),
    reason,
    scopeType,
    requestedBy,
    status: "pending",
    requestedAt: new Date(),
  };

  booking.bookingDetails.priceChanges.push(newChange);
  await booking.save();

  // WhatsApp #17 — scope ADDITION asks the customer to approve (best-effort).
  // {{1}} name, {{2}} previous total, {{3}} additional, {{4}} new total.
  // Reductions are handled at admin approval time (#18), not here.
  try {
    const c = booking?.customer || {};
    const st = booking?.serviceType;
    const addTpl =
      st === "house_painting"
        ? "hp_scope_change_addition"
        : st === "deep_cleaning"
          ? "dc_scope_change_addition"
          : null;
    if (scopeType === "Added" && c.phone && addTpl) {
      await sendWhatsAppTemplate(c.phone, addTpl, {
        bodyParams: [
          c.name || "there",
          String(booking.bookingDetails.finalTotal || 0),
          String(Math.abs(Number(adjustmentAmount)) || 0),
          String(proposedTotal),
        ],
        buttons: [
          { type: "button", sub_type: "url", text: String(booking._id) },
        ],
      });
    }
  } catch (err) {
    console.error("[requestPriceChange] WA addition failed:", err?.message);
  }

  const newNotification = {
    bookingId: booking._id,
    notificationType: "PRICE_CHANGES_REQUEST",
    thumbnailTitle: "Scope Changes Requested",
    notifyTo: "admin",
    message: `Scope change requested with ₹${adjustmentAmount}`,
    // metadata: { user_id, order_status },
    status: "unread",
    created_at: new Date(),
  };
  await notificationSchema.create(newNotification);
  res.json({
    success: true,
    message: "Price change requested",
    change: newChange,
  });
};

exports.approvePriceChange = async (req, res) => {
  const { bookingId } = req.params;
  const { approvedBy } = req.body; // "admin" or "customer"

  const booking = await UserBooking.findById(bookingId);
  const d = booking.bookingDetails;

  const pendingChange = d.priceChanges
    .slice() // copy
    .reverse() // get latest first
    .find((c) => c.status === "pending");

  if (!pendingChange) {
    return res
      .status(400)
      .json({ error: "No pending price change to approve" });
  }
  d.priceUpdateRequestedToUser = false;
  d.priceUpdateRequestedToAdmin = false;
  // Approve it
  pendingChange.status = "approved";
  pendingChange.approvedBy = approvedBy;
  pendingChange.approvedAt = new Date();

  // Capture the total BEFORE the change for the WhatsApp summary (#18).
  const previousTotal = Number(d.finalTotal || 0);

  // Update finalTotal
  d.finalTotal = pendingChange.proposedTotal;

  // Recalculate unpaid installments
  recalculateInstallments(d);

  await booking.save();

  // WhatsApp #18 — scope REDUCTION, sent once admin approves (best-effort).
  // {{1}} name, {{2}} previous total, {{3}} amount reduced, {{4}} new total.
  try {
    const c = booking?.customer || {};
    const st = booking?.serviceType;
    const redTpl =
      st === "house_painting"
        ? "hp_scope_change_reduction"
        : st === "deep_cleaning"
          ? "dc_scope_change_reduction"
          : null;
    if (pendingChange.scopeType === "Reduced" && c.phone && redTpl) {
      const opts = {
        bodyParams: [
          c.name || "there",
          String(previousTotal),
          String(Math.abs(Number(pendingChange.adjustmentAmount)) || 0),
          String(pendingChange.proposedTotal),
        ],
      };
      // HP's single "Call PM" button is a dynamic URL (needs a param); DC's
      // "Call Supervisor" button is static (no param).
      if (st === "house_painting") {
        opts.buttons = [
          { type: "button", sub_type: "url", text: String(booking._id) },
        ];
      }
      await sendWhatsAppTemplate(c.phone, redTpl, opts);
    }
  } catch (err) {
    console.error("[approvePriceChange] WA reduction failed:", err?.message);
  }

  res.json({ success: true, finalTotal: d.finalTotal });
};

exports.rejectPriceChange = async (req, res) => {
  const { bookingId } = req.params;
  const { rejectedBy } = req.body;

  const booking = await UserBooking.findById(bookingId);
  const d = booking.bookingDetails;

  const pendingChange = d.priceChanges
    .slice()
    .reverse()
    .find((c) => c.status === "pending");

  if (!pendingChange) {
    return res.status(400).json({ error: "No pending price change to reject" });
  }
  d.priceUpdateRequestedToUser = false;
  d.priceUpdateRequestedToAdmin = false;
  pendingChange.status = "rejected";
  pendingChange.rejectedBy = rejectedBy;
  pendingChange.rejectedAt = new Date();

  await booking.save();
  res.json({ success: true, message: "Price change rejected" });
};

exports.cancelJob = async (req, res) => {
  try {
    const { bookingId, status, assignedProfessional } = req.body;

    if (!bookingId) {
      return res.status(400).json({ message: "bookingId is required" });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    const updateFields = {};
    if (status) updateFields["bookingDetails.status"] = status;
    if (assignedProfessional)
      updateFields.assignedProfessional = assignedProfessional;

    const updatedBooking = await UserBooking.findByIdAndUpdate(
      bookingId,
      { $set: updateFields },
      { new: true },
    );

    res.status(200).json({ message: "Job Cancelled", booking: updatedBooking });
  } catch (error) {
    console.error("Error updating booking:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

exports.getCustomerPaymentsForMD = async (req, res) => {
  try {
    const { vendorId } = req.params;

    if (!vendorId) {
      return res.status(400).json({
        success: false,
        message: "Vendor ID required",
        payments: [],
      });
    }

    const bookings = await UserBooking.find({
      "assignedProfessional.professionalId": vendorId,
    });

    const paymentDetails = bookings.flatMap((booking) => {
      return (booking.payments || [])
        .filter((p) => {
          // ignore site visit
          if (p?.purpose === "site_visit") return false;

          // must have method + amount
          if (!p?.method || !Number(p?.amount)) return false;

          // ✅ allow CASH without providerRef
          // for ONLINE payments, providerRef should exist (optional strictness)
          if (String(p.method).toLowerCase() !== "cash" && !p?.providerRef)
            return false;

          return true;
        })
        .map((p) => {
          const paidAt = p.at ? new Date(p.at) : null;
          // #8b: the server runs in UTC, so moment(paidAt).format() showed the
          // time ~5.5h off in the vendor app. Force IST (UTC+5:30).
          const paidDate = paidAt
            ? moment(paidAt).utcOffset(330).format("DD/MM/YYYY")
            : "";
          const paidTime = paidAt
            ? moment(paidAt).utcOffset(330).format("hh:mm:ss A")
            : "";

          const installment = p.installment || "";
          const paymentType =
            installment === "first"
              ? "Booking Payment"
              : installment === "final"
                ? "Final Payment"
                : installment === "second"
                  ? "Second Payment"
                  : "Partial Payment";

          return {
            customerName: booking?.customer?.name || "-",
            bookingId: booking?.bookingDetails?.booking_id || "-",
            leadId: booking?._id,
            paymentDate: paidAt ? paidAt.toISOString() : null,
            paidDate,
            paidTime,
            paymentType,
            amount: Number(p.amount),
            method: p.method,
            providerRef: p.providerRef || null, // ✅ cash will be null
            formattedPaymentDate: paidAt ? `${paidDate} ${paidTime}` : "",
          };
        });
    });

    // ✅ Sort by latest payment time (final payment will appear)
    paymentDetails.sort(
      (a, b) => new Date(b.paymentDate) - new Date(a.paymentDate),
    );

    return res.status(200).json({
      success: true,
      payments: paymentDetails,
    });
  } catch (error) {
    console.error("Error finding payments for the vendor:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      payments: [],
    });
  }
};

exports.updateStatus = async (req, res) => {
  try {
    const { bookingId, status, vendorId, reasonForCancelled, cancelledBy } =
      req.body;
    if (!bookingId)
      return res.status(400).json({ message: "bookingId is required" });

    const booking = await UserBooking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const actingVendorId =
      vendorId || booking?.assignedProfessional?.professionalId;
    if (!actingVendorId)
      return res.status(400).json({
        message: "vendorId is required (or assign a professional first)",
      });

    // "Customer Cancelled"
    // booking-level fields
    const updateFields = {};
    if (status) updateFields["bookingDetails.status"] = status;
    if (reasonForCancelled)
      updateFields["bookingDetails.reasonForCancelled"] = reasonForCancelled;

    // ensure invite exists
    await UserBooking.updateOne(
      {
        _id: bookingId,
        "invitedVendors.professionalId": { $ne: String(actingVendorId) },
      },
      {
        $addToSet: {
          invitedVendors: {
            professionalId: String(actingVendorId),
            invitedAt: new Date(),
            responseStatus: "pending",
          },
        },
      },
    );

    // build invite patch
    const patch = mapStatusToInvite(status, cancelledBy);

    const setOps = {
      ...updateFields,
      "invitedVendors.$[iv].respondedAt": new Date(),
    };
    if (patch.responseStatus)
      setOps["invitedVendors.$[iv].responseStatus"] = patch.responseStatus;
    if (patch.cancelledAt)
      setOps["invitedVendors.$[iv].cancelledAt"] = patch.cancelledAt;
    if (patch.cancelledBy)
      setOps["invitedVendors.$[iv].cancelledBy"] = patch.cancelledBy;

    const updated = await UserBooking.findOneAndUpdate(
      { _id: bookingId },
      { $set: setOps },
      {
        new: true,
        runValidators: true,
        arrayFilters: [{ "iv.professionalId": String(actingVendorId) }],
      },
    );

    if (!updated)
      return res
        .status(404)
        .json({ message: "Booking not found after update" });

    const vendorName = booking?.assignedProfessional?.name;
    const ID = booking?.bookingDetails.booking_id;

    await notificationSchema.create({
      bookingId: booking._id,
      notificationType: "VENDOR_CANCEL_REQUESTED",
      thumbnailTitle: "Vendor Cancel Requested",
      message: `Vendor ${vendorName} marked Lead #${ID} as cancelled.`,
      status: "unread",
      created_at: new Date(),
      notifyTo: "admin",
    });

    // WhatsApp to the customer on status change (best-effort, non-blocking).
    // HP unreachable takes {{1}} name + {{2}} phone; DC unreachable takes only
    // {{1}} name. Both cancelled templates take just {{1}} name.
    try {
      const c = booking?.customer || {};
      const st = booking?.serviceType;
      // #9 — "Customer Unreachable" before the survey = genuine unreachable
      // (send the WhatsApp). The SAME status marked AFTER the survey is
      // completed means "No Answer/Pick Up" for the hiring call — do NOT send
      // the unreachable WhatsApp then. Detect via the pre-update status.
      const preStatus = String(
        booking?.bookingDetails?.status || "",
      ).toLowerCase();
      const afterSurvey = [
        "survey completed",
        "pending hiring",
        "hired",
        "project ongoing",
        "waiting for final payment",
        "project completed",
        "job ongoing",
        "job completed",
      ].includes(preStatus);
      if (c.phone && status === "Customer Unreachable" && !afterSurvey) {
        if (st === "house_painting") {
          await sendWhatsAppTemplate(c.phone, "hp_customer_unreachable", {
            bodyParams: [c.name || "there", String(c.phone)],
          });
        } else if (st === "deep_cleaning") {
          await sendWhatsAppTemplate(c.phone, "dc_customer_unreachable", {
            bodyParams: [c.name || "there"],
          });
        }
      } else if (c.phone && status === "Customer Cancelled") {
        if (st === "house_painting") {
          await sendWhatsAppTemplate(c.phone, "hp_customer_cancelled_v2", {
            bodyParams: [c.name || "there"],
          });
        } else if (st === "deep_cleaning") {
          await sendWhatsAppTemplate(c.phone, "dc_customer_cancelled", {
            bodyParams: [c.name || "there"],
          });
        }
      }
    } catch (err) {
      console.error("[updateStatus] WA template failed:", err?.message);
    }

    res.status(200).json({ message: "Status Updated", booking: updated });
  } catch (error) {
    console.error("Error updating booking:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// reschedule booking by vendor
exports.rescheduleBooking = async (req, res) => {
  try {
    const { bookingId, vendorId, slotDate, slotTime } = req.body;

    if (!bookingId || !slotDate || !slotTime) {
      return res.status(400).json({
        message: "bookingId, slotDate and slotTime are required",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    const actingVendorId =
      vendorId || booking.assignedProfessional?.professionalId;

    if (!actingVendorId) {
      return res.status(400).json({ message: "vendorId is required" });
    }

    // Block rescheduling INTO a slot the vendor already has another
    // booking at — otherwise they later try to accept a third lead at
    // the same time and the conflict check fires too late. Same
    // validation the customer/admin booking paths use.
    const durationMinutes = computeBookingDuration(booking);
    if (durationMinutes) {
      try {
        await validateVendorSlotAvailable({
          vendorId: String(actingVendorId),
          date: slotDate,
          slotTime,
          durationMinutes,
          serviceType: booking.serviceType,
          excludeBookingId: String(bookingId),
        });
      } catch (e) {
        // On 409, surface a clear message and the conflicting time so
        // the vendor app can show "pick another slot" without errors.
        return res.status(e.status || 409).json({
          success: false,
          message:
            e.message ||
            "You already have another booking at this slot — please pick a different time.",
          conflict: { slotDate, slotTime, vendorId: String(actingVendorId) },
        });
      }
    }

    // #3 — a HIRED House Painting / Deep Cleaning project that is rescheduled
    // must NOT revert to the start-survey "Rescheduled" state. Keep its current
    // status (and all hiring/payment state) and only change the date & time.
    // Only a pre-survey (not-yet-hired) booking moves to "Rescheduled". (The
    // admin reschedule path already does this; the vendor path did not.)
    const isHiredProject =
      Boolean(booking.assignedProfessional?.hiring?.hiredDate) ||
      booking.bookingDetails?.firstPayment?.status === "paid" ||
      [
        "Hired",
        "Project Ongoing",
        "Waiting for final payment",
        "Project Completed",
        "Job Ongoing",
        "Job Completed",
      ].includes(booking.bookingDetails?.status);

    // ✅ Update booking safely
    const setPatch = {
      "selectedSlot.slotDate": slotDate,
      "selectedSlot.slotTime": slotTime,
    };
    if (!isHiredProject) {
      setPatch["bookingDetails.status"] = "Rescheduled";
    }
    // #15 — preserve the ORIGINAL slot the first time a vendor reschedules, so
    // the admin panel shows the original booking time (the admin-reschedule
    // path already stamps originalSlot; the vendor path did not).
    if (!booking?.originalSlot?.slotDate && !booking?.originalSlot?.slotTime) {
      setPatch["originalSlot.slotDate"] = booking?.selectedSlot?.slotDate || "";
      setPatch["originalSlot.slotTime"] = booking?.selectedSlot?.slotTime || "";
    }

    const updatedBooking = await UserBooking.findByIdAndUpdate(
      bookingId,
      { $set: setPatch },
      { new: true },
    );

    // Bust the slot cache for BOTH the old and new dates so other
    // customers' slot pickers reflect this vendor's new commitment.
    const oldDate = booking?.selectedSlot?.slotDate;
    if (oldDate && oldDate !== slotDate) {
      invalidateForDate(oldDate).catch((err) =>
        console.error("[rescheduleBooking] old-date invalidate failed:", err?.message),
      );
    }
    invalidateForDate(slotDate).catch((err) =>
      console.error("[rescheduleBooking] new-date invalidate failed:", err?.message),
    );

    // WhatsApp #7 — reschedule confirmation to the customer (best-effort).
    // {{1}} name, {{2}} new time slot, {{3}} address.
    try {
      const c = booking?.customer || {};
      if (c.phone && booking?.serviceType === "house_painting") {
        const slot = `${slotDate} ${slotTime}`.trim();
        // Include the house/flat number in front of the street area (#10).
        const addr =
          [booking?.address?.houseFlatNumber, booking?.address?.streetArea]
            .map((x) => String(x || "").trim())
            .filter(Boolean)
            .join(", ") || "your address";
        await sendWhatsAppTemplate(c.phone, "hp_customer_reschedule_v2", {
          bodyParams: [c.name || "there", slot, addr],
        });
      } else if (c.phone && booking?.serviceType === "deep_cleaning") {
        // #7 DC — {{1}} name, {{2}} new date, {{3}} new time. Fires the moment
        // dc_customer_reschedule_v2 is approved (best-effort; no-op if not yet).
        await sendWhatsAppTemplate(c.phone, "dc_customer_reschedule_v2", {
          bodyParams: [c.name || "there", slotDate, slotTime],
        });
      }
    } catch (err) {
      console.error("[rescheduleBooking] WA template failed:", err?.message);
    }

    return res.status(200).json({
      message: "Booking rescheduled successfully",
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Error rescheduling booking:", error);
    return res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
};

// cancellling by customer from the website
// won't count this in Vendor's performance, this lead will vanish from the android app
// #3 — update a booking's address + coordinates from the customer Booking Page.
exports.updateBookingAddress = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { houseFlatNumber, streetArea, landMark, city, lat, lng } =
      req.body || {};

    if (!bookingId) {
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const latN = Number(lat);
    const lngN = Number(lng);

    booking.address = {
      ...(booking.address || {}),
      houseFlatNumber: houseFlatNumber ?? booking.address?.houseFlatNumber ?? "",
      streetArea: streetArea ?? booking.address?.streetArea ?? "",
      landMark: landMark ?? booking.address?.landMark ?? "",
      city: city ?? booking.address?.city ?? "",
      location: {
        type: "Point",
        coordinates:
          Number.isFinite(lngN) && Number.isFinite(latN)
            ? [lngN, latN]
            : booking.address?.location?.coordinates || [0, 0],
      },
    };

    await booking.save({ validateBeforeSave: false });

    return res.status(200).json({
      success: true,
      message: "Address updated successfully",
      booking,
    });
  } catch (error) {
    console.error("updateBookingAddress error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

exports.cancelLeadFromWebsite = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { bookingId, status } = req.body;

    if (!bookingId)
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });

    if (!status)
      return res
        .status(400)
        .json({ success: false, message: "status is required" });

    await session.withTransaction(async () => {
      const booking = await UserBooking.findById(bookingId).session(session);
      if (!booking) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      // 1) Update booking status
      const updateFields = {
        "bookingDetails.status": status,
        "bookingDetails.updatedAt": new Date(),
      };

      // 2) Refund logic only when vendor already accepted (and booking is deep_cleaning if needed)
      // Decide which statuses should trigger refund
      const refundTriggerStatuses = [
        "customer cancelled",
        "cancelled",
        "canceled",
      ];
      const shouldRefund = refundTriggerStatuses.includes(norm(status));

      // #5 — when the customer cancels from the booking page, move the record
      // to the dismissed section and kill the payment link so "Pay Now" can no
      // longer be used.
      if (shouldRefund) {
        updateFields["isDismmised"] = true;
        updateFields["bookingDetails.paymentLink.isActive"] = false;
      }

      // Find accepted vendor from invitedVendors
      const acceptedInvite = (booking.invitedVendors || []).find(
        (v) => norm(v.responseStatus) === "accepted",
      );

      if (shouldRefund && acceptedInvite?.professionalId) {
        const vendorId = String(acceptedInvite.professionalId);

        // ✅ Prevent double refund
        if (!acceptedInvite.coinsRefunded) {
          // 3) Compute refund coins
          // Based on your latest clarification: coinDeduction already includes quantity.
          // So sum directly, do NOT multiply with quantity.
          const coinsToRefund = (booking.service || []).reduce((sum, s) => {
            return sum + Number(s.coinDeduction || 0);
          }, 0);

          if (coinsToRefund > 0) {
            // 4) Add coins back to vendor wallet
            const vendor = await vendorAuthSchema
              .findById(vendorId)
              .session(session);
            if (!vendor) {
              const err = new Error("Vendor not found for refund");
              err.statusCode = 404;
              throw err;
            }

            const currentCoins = Number(vendor?.wallet?.coins || 0);
            vendor.wallet.coins = currentCoins + coinsToRefund;
            vendor.wallet.canRespondLead = vendor.wallet.coins > 0;

            await vendor.save({ session });

            // 5) Store transaction history (refund)
            await walletTransaction.create(
              [
                {
                  vendorId: vendorId,
                  title: `Lead cancellation refund`,
                  amount: 0,
                  coin: coinsToRefund,
                  gst18Perc: 0,
                  totalPaid: 0,
                  transactionType: "cancellation refund",
                  type: "added",
                  date: new Date(),
                  meta: {
                    bookingId: String(booking._id),
                    bookingCode: booking?.bookingDetails?.booking_id,
                    reason: status,
                    serviceType: booking?.serviceType,
                  },
                },
              ],
              { session },
            );

            // 6) Mark refunded in invitedVendors entry (idempotency)
            // We'll update via arrayFilters
            updateFields["invitedVendors.$[iv].coinsRefunded"] = true;
            updateFields["invitedVendors.$[iv].coinsRefundedAt"] = new Date();
            updateFields["invitedVendors.$[iv].coinsRefundedValue"] =
              coinsToRefund;
          }
        }
      }

      const updated = await UserBooking.findByIdAndUpdate(
        bookingId,
        { $set: updateFields },
        {
          new: true,
          runValidators: true,
          session,
          arrayFilters: acceptedInvite?.professionalId
            ? [{ "iv.professionalId": String(acceptedInvite.professionalId) }]
            : undefined,
        },
      );

      if (!updated) {
        const err = new Error("Booking not found after update");
        err.statusCode = 404;
        throw err;
      }

      // 7) Notification to admin (your existing logic)
      const customerName = booking?.customer?.name;
      const customer_id = booking?.customer?.customerId;
      const ID = booking?.bookingDetails?.booking_id;

      await notificationSchema.create(
        [
          {
            bookingId: booking._id,
            notificationType: "CUSTOMER_CANCEL_REQUESTED",
            thumbnailTitle: "Lead Cancel Requested",
            message: `Customer ${customerName} has requested cancellation for Lead #${ID}.`,
            metaData: {
              customer_id,
              customerMsg: `Your booking #${ID} has been cancelled.`,
            },
            status: "unread",
            created_at: new Date(),
            notifyTo: "admin",
          },
        ],
        { session },
      );

      res.locals.updatedBooking = updated;
    });

    return res.status(200).json({
      success: true,
      message: "Booking cancelled successfully",
      booking: res.locals.updatedBooking,
    });
  } catch (error) {
    console.error("Error cancelling booking:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Server error",
    });
  } finally {
    session.endSession();
  }
};
// #16 — Admin manually cancels a "Pending Hiring": revert the booking to its
// pre-hiring (Survey Completed) state from the stored backup and deactivate the
// payment link, so a customer who opens the pay page sees the old site-visit
// details with no pay-now option. Same revert the auto-cancel worker does, but
// without the time gate (admin can cancel any time while pending hiring).
exports.adminCancelPendingHiring = async (req, res) => {
  try {
    const { bookingId } = req.body;
    if (!bookingId) {
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    }

    const now = new Date();
    const updateRes = await UserBooking.updateOne(
      {
        _id: bookingId,
        "bookingDetails.status": "Pending Hiring",
        "bookingDetails.isJobStarted": false,
        "assignedProfessional.hiring.backup.bookingDetails": { $exists: true },
        "assignedProfessional.hiring.backup.selectedSlot": { $exists: true },
      },
      [
        {
          $set: {
            bookingDetails: "$assignedProfessional.hiring.backup.bookingDetails",
            selectedSlot: "$assignedProfessional.hiring.backup.selectedSlot",
            "assignedProfessional.hiring.status": "cancelled",
            "assignedProfessional.hiring.cancelReason": "admin-cancelled",
            "assignedProfessional.hiring.cancelledAt": now,
          },
        },
        { $set: { "bookingDetails.paymentLink.isActive": false } },
        { $unset: "assignedProfessional.hiring.backup" },
      ],
    );

    if (updateRes.modifiedCount !== 1) {
      return res.status(400).json({
        success: false,
        message:
          "Could not cancel hiring — booking is not in 'Pending Hiring' or has no restore point.",
      });
    }

    // #16 — markPendingHiring had locked the finalized quote; unlock it now so
    // the vendor's "Mark Hiring" button (disabled while any quote is locked)
    // is re-enabled and they can mark hiring again.
    try {
      const reverted = await UserBooking.findById(bookingId).lean();
      await unlockRelatedQuotesByHiring(reverted, "admin-cancel");

      // #5 — notify the vendor their hiring was cancelled; clicking it opens
      // the lead in the app via bookingId.
      const vId = reverted?.assignedProfessional?.professionalId;
      if (vId) {
        await vendorNotification.create({
          vendorId: String(vId),
          notificationType: "HIRING_CANCELLED",
          thumbnailTitle: "Hiring Cancelled",
          message:
            "This hiring was cancelled. The lead is back to Survey Completed.",
          status: "unread",
          metaData: { bookingId: String(bookingId) },
        });
      }
    } catch (e) {
      console.error(
        "[adminCancelPendingHiring] quote unlock / notify failed:",
        e?.message,
      );
    }

    return res.status(200).json({
      success: true,
      message: "Pending hiring cancelled; lead reverted to Survey Completed.",
    });
  } catch (e) {
    console.error("adminCancelPendingHiring error", e);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: e.message });
  }
};

// #5 — Standalone refund: records a refund on a booking WITHOUT changing its
// status (the lead is NOT cancelled). Refund accumulates and can never exceed
// the amount the customer has paid minus what was already refunded.
exports.recordAdminRefund = async (req, res) => {
  try {
    const { bookingId, refundAmount } = req.body;
    if (!bookingId) {
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    }
    const amt = Number(refundAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "A valid refundAmount is required" });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const d = booking.bookingDetails || {};
    // #7a — Total Amount Paid = the actual money received, read from the payments
    // ledger (which already includes the site-visit charge when collected). The
    // old `paidAmount + siteVisitCharges` double-counted the site visit for
    // bookings whose paidAmount already included it (a ₹2 charge became ₹4), so
    // the refundable cap was too high. Fall back to the milestone + site-visit
    // figures only for legacy bookings with no ledger.
    const ledgerPaid = (booking.payments || []).reduce(
      (s, p) => s + Number(p?.amount || 0),
      0,
    );
    const paid =
      ledgerPaid > 0
        ? ledgerPaid
        : Number(d.paidAmount || 0) + Number(d.siteVisitCharges || 0);
    const already = Number(d.refundAmount || 0);
    const refundable = Math.max(0, paid - already);

    if (amt > refundable) {
      return res.status(400).json({
        success: false,
        message: `Refund (₹${amt}) cannot exceed the refundable amount (₹${refundable}).`,
      });
    }

    const newRefundTotal = already + amt;
    d.refundAmount = newRefundTotal;
    d.refundedAt = new Date();
    pushRefundEntry(d, amt, "admin_refund", already, booking.createdDate);
    // Reflect the refund in payment status without touching booking status.
    d.paymentStatus =
      newRefundTotal >= paid ? "Refunded" : "Partial Payment";
    booking.bookingDetails = d;
    // #5d — skip full-document validation so a refund can be recorded even on
    // an older/time-crossed booking with a since-invalidated field.
    await booking.save({ validateBeforeSave: false });

    // #5c — WhatsApp the customer that a refund was processed (HP template;
    // best-effort — never block the refund on a WhatsApp hiccup).
    try {
      const c = booking?.customer || {};
      if (c.phone) {
        // #7 — service-aware: HP and DC each have their own refund template.
        const refundTpl =
          booking?.serviceType === "deep_cleaning"
            ? "dc_refund_confirmation"
            : "hp_refund_confirmation";
        await sendWhatsAppTemplate(c.phone, refundTpl, {
          bodyParams: [c.name || "there", String(amt)],
        });
      }
    } catch (e) {
      console.error("[recordAdminRefund] WA refund failed:", e?.message);
    }

    // Surface it in the admin feed.
    try {
      await notificationSchema.create({
        bookingId: booking._id,
        notificationType: "LEAD_CANCELLED",
        thumbnailTitle: "Refund Processed",
        message: `Refund of Rs.${amt} processed${
          booking?.customer?.name ? ` for ${booking.customer.name}` : ""
        }. Total refunded: Rs.${newRefundTotal}.`,
        status: "unread",
        created_at: new Date(),
        notifyTo: "admin",
      });
    } catch (e) {
      console.error("[recordAdminRefund] admin notify failed:", e?.message);
    }

    return res.status(200).json({
      success: true,
      message: "Refund recorded successfully",
      refundAmount: newRefundTotal,
      lastRefund: amt,
    });
  } catch (error) {
    console.error("recordAdminRefund error", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

exports.bookingCancelledbyAdmin = async (req, res) => {
  try {
    const { bookingId, refundAmount = 0 } = req.body;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        message: "bookingId is required",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    const d = booking.bookingDetails;
    d.status = "Admin Cancelled";
    // ===============================
    // REFUND LOGIC (#5 — ACCUMULATE, never overwrite)
    // ===============================
    const amt = Number(refundAmount) || 0;
    // Pending points #10a — the amount actually refunded (after the cap),
    // used for the WhatsApp + notifications instead of the raw request.
    let appliedRefund = 0;
    if (amt > 0) {
      const alreadyRefunded = Number(d.refundAmount || 0);
      // #7a — use the payments ledger (actual money received, site visit
      // included) instead of paidAmount + siteVisitCharges, which double-counted
      // the site visit for bookings whose paidAmount already included it.
      const ledgerPaid = (booking.payments || []).reduce(
        (s, p) => s + Number(p?.amount || 0),
        0,
      );
      const paid =
        ledgerPaid > 0
          ? ledgerPaid
          : Number(d.paidAmount || 0) + Number(d.siteVisitCharges || 0);
      const refundableNow = Math.max(0, paid - alreadyRefunded);
      // Cap the NEW refund so the cumulative total never exceeds what was paid.
      const applied = Math.min(amt, refundableNow);
      appliedRefund = applied;
      const newTotal = alreadyRefunded + applied;
      d.refundAmount = newTotal;
      d.paymentStatus = newTotal >= paid ? "Refunded" : "Partial Payment";
      d.refundedAt = new Date();
      pushRefundEntry(d, applied, "admin_cancel", alreadyRefunded, booking.createdDate);
    }

    d.cancelApprovedAt = new Date();

    // #5d — skip full-document validation so an admin can cancel/refund even on
    // an older/time-crossed booking (previously threw a 500).
    await booking.save({ validateBeforeSave: false });

    // #5c — WhatsApp the customer. The cancellation message and the refund
    // message are sent INDEPENDENTLY: a failure in one (e.g. a template
    // rejected by Finbite) must never block or mask the other. Previously
    // both lived in one try, with the cancellation awaited first — so if its
    // template errored, the refund message was silently skipped (and only a
    // refund message was seen when the earlier standalone refund fired).
    const c = booking?.customer || {};
    const st = booking?.serviceType;

    // 1) Lead-cancelled message (always, regardless of refund).
    if (c.phone && st === "house_painting") {
      try {
        const r = await sendWhatsAppTemplate(c.phone, "hp_customer_cancelled_v2", {
          bodyParams: [c.name || "there"],
        });
        console.log("[bookingCancelledbyAdmin] WA cancel sent:", JSON.stringify(r));
      } catch (e) {
        console.error("[bookingCancelledbyAdmin] WA cancel failed:", e?.message);
      }
    } else if (c.phone && st === "deep_cleaning") {
      try {
        const r = await sendWhatsAppTemplate(c.phone, "dc_customer_cancelled", {
          bodyParams: [c.name || "there"],
        });
        console.log("[bookingCancelledbyAdmin] WA cancel sent:", JSON.stringify(r));
      } catch (e) {
        console.error("[bookingCancelledbyAdmin] WA cancel failed:", e?.message);
      }
    }

    // 2) Refund confirmation, only when a refund was given alongside the cancel.
    //    #7 — service-aware so DC refunds also get a confirmation.
    if (amt > 0 && appliedRefund <= 0) {
      console.warn(
        "[bookingCancelledbyAdmin] refund requested but nothing refundable — WA refund skipped",
        { bookingId, requested: amt },
      );
    }
    if (c.phone && appliedRefund > 0) {
      try {
        const refundTpl =
          st === "deep_cleaning"
            ? "dc_refund_confirmation"
            : "hp_refund_confirmation";
        const r = await sendWhatsAppTemplate(c.phone, refundTpl, {
          bodyParams: [c.name || "there", String(appliedRefund)],
        });
        console.log("[bookingCancelledbyAdmin] WA refund sent:", JSON.stringify(r));
      } catch (e) {
        console.error("[bookingCancelledbyAdmin] WA refund failed:", e?.message);
      }
    }

    // ===============================
    // NOTIFICATION
    // ===============================
    const message =
      appliedRefund > 0
        ? `A refund of Rs.${appliedRefund} has been initiated.`
        : "Your cancellation request has been approved.";

    await notificationSchema.create({
      bookingId: booking._id,
      notificationType: "CANCEL_REQUEST_ACCEPTED",
      thumbnailTitle: "Cancel Request Approved",
      message,
      status: "unread",
      created_at: new Date(),
      notifyTo: "customer",
    });

    // #5 — also surface the cancellation in the admin feed so admin can review
    // it and decide/adjust the refund from the lead description page.
    try {
      await notificationSchema.create({
        bookingId: booking._id,
        notificationType: "LEAD_CANCELLED",
        thumbnailTitle: "Lead Cancelled",
        message: `Lead cancelled${
          booking?.customer?.name ? ` for ${booking.customer.name}` : ""
        }.${appliedRefund > 0 ? ` Refund of Rs.${appliedRefund} initiated.` : " Decide the refund amount if applicable."}`,
        status: "unread",
        created_at: new Date(),
        notifyTo: "admin",
      });
    } catch (e) {
      console.error("[bookingCancelledbyAdmin] admin notify failed:", e?.message);
    }

    return res.status(200).json({
      success: true,
      message: "Booking cancelled by admin successfully",
      refundAmount,
    });
  } catch (error) {
    console.error("Error while approving cancellation request:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

exports.approveCancelRequestAndRefund = async (req, res) => {
  try {
    const { bookingId, refundAmount = 0 } = req.body;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        message: "bookingId is required",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    // Include "Admin Cancelled" so admin can initiate a refund later via the
    // "Refund" button on an admin-cancelled lead (#14).
    const cancelledStatuses = ["Cancelled", "Customer Cancelled", "Admin Cancelled"];

    // Booking must already be cancelled
    if (!cancelledStatuses.includes(booking.bookingDetails?.status)) {
      return res.status(400).json({
        success: false,
        message: "Booking is not in cancelled state",
      });
    }

    const d = booking.bookingDetails;
    const cancelRequestedBy =
      booking.bookingDetails?.status === "Cancelled" ? "customer" : "vendor";

    // ===============================
    // REFUND LOGIC
    // ===============================
    if (Number(refundAmount) > 0) {
      // This endpoint sets the refund TOTAL; log only the increase as a new
      // ledger entry so the money dashboard never double-counts.
      const prevTotal = Number(d.refundAmount || 0);
      const newTotal = Number(refundAmount);
      d.refundAmount = newTotal;
      d.paymentStatus = "Refunded";
      d.refundedAt = new Date();
      pushRefundEntry(d, newTotal - prevTotal, "cancel_approval", prevTotal, booking.createdDate);
    }
    d.hasLeadLocked = cancelRequestedBy === "vendor" ? true : false;
    d.cancelApprovedAt = new Date();
    // d.cancelApprovedBy = "admin";

    await booking.save();

    // WhatsApp #28 — refund confirmation (House Painting, best-effort).
    // {{1}} name, {{2}} refund amount. No buttons.
    try {
      const c = booking?.customer || {};
      if (refundAmount > 0 && c.phone) {
        // #7 — service-aware: HP and DC each have their own refund template.
        const refundTpl =
          booking?.serviceType === "deep_cleaning"
            ? "dc_refund_confirmation"
            : "hp_refund_confirmation";
        await sendWhatsAppTemplate(c.phone, refundTpl, {
          bodyParams: [c.name || "there", String(refundAmount)],
        });
      }
    } catch (err) {
      console.error("[approveCancelRefund] WA refund failed:", err?.message);
    }

    // ===============================
    // NOTIFICATION
    // ===============================
    const message =
      refundAmount > 0
        ? `A refund of Rs.${refundAmount} has been initiated.`
        : "Your cancellation request has been approved.";

    await notificationSchema.create({
      bookingId: booking._id,
      notificationType: "CANCEL_REQUEST_ACCEPTED",
      thumbnailTitle: "Cancel Request Approved",
      message,
      status: "unread",
      created_at: new Date(),
      notifyTo: "customer",
    });

    return res.status(200).json({
      success: true,
      message: "Cancellation approved successfully",
      refundAmount,
    });
  } catch (error) {
    console.error("Error while approving cancellation request:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

// HOUSE PAINTING - FIRST PAYMENT REQUESTED - LINK SENT
exports.markPendingHiring = async (req, res) => {
  try {
    const { bookingId, startDate, teamMembers, noOfDays, quotationId } =
      req.body;

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid bookingId" });
    }
    if (!mongoose.Types.ObjectId.isValid(quotationId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid quotationId" });
    }

    const quotationObjectId = new mongoose.Types.ObjectId(quotationId);

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const quoteDoc = await Quote.findById(quotationObjectId).lean();
    if (!quoteDoc) {
      return res
        .status(400)
        .json({ success: false, message: "Quotation not found" });
    }

    // Pending points #8/#9 — re-check on save that none of the chosen team
    // members is already on another active project (or on leave) on these
    // dates. Before, only the app checked, so two hirings could book the same
    // member for the same day.
    {
      const wantDays = Array.from(
        { length: Math.max(1, Number(noOfDays) || 1) },
        (_, i) => moment(startDate).add(i, "days").format("YYYY-MM-DD"),
      );
      const wantIds = new Set(
        (teamMembers || []).map((m) => String(m?._id || m?.memberId || m)),
      );
      const vendorId = booking?.assignedProfessional?.professionalId;
      if (vendorId && wantIds.size) {
        const clashes = await UserBooking.find(
          {
            _id: { $ne: booking._id },
            "assignedProfessional.professionalId": vendorId,
            "assignedProfessional.hiring.status": "active",
            "assignedProfessional.hiring.projectDate": { $in: wantDays },
          },
          { "assignedProfessional.hiring.teamMember": 1 },
        ).lean();
        const busy = new Set();
        clashes.forEach((b) =>
          (b?.assignedProfessional?.hiring?.teamMember || []).forEach((tm) => {
            if (wantIds.has(String(tm.memberId))) busy.add(tm.memberName || String(tm.memberId));
          }),
        );
        let onLeave = [];
        try {
          const v = await vendorAuthSchema
            .findById(vendorId, { team: 1 })
            .lean();
          onLeave = (v?.team || [])
            .filter(
              (m) =>
                wantIds.has(String(m._id)) &&
                (m.markedLeaves || []).some((d) => wantDays.includes(d)),
            )
            .map((m) => m.name);
        } catch (e) {
          // leave check is best-effort
        }
        if (busy.size || onLeave.length) {
          const names = [...busy, ...onLeave].filter(Boolean).join(", ");
          return res.status(409).json({
            success: false,
            message: `Team not available on the selected dates${
              names ? ` (${names})` : ""
            }. Please pick another date or team.`,
          });
        }
      }
    }

    const backup = {
      bookingDetails: JSON.parse(JSON.stringify(booking.bookingDetails || {})),
      selectedSlot: JSON.parse(JSON.stringify(booking.selectedSlot || {})),
      // optional: if you want to restore older hiring too
      // prevHiring: JSON.parse(
      //   JSON.stringify(booking?.assignedProfessional?.hiring || null)
      // ),
    };

    // Lock finalized quote
    try {
      await Quote.updateOne(
        { _id: quotationObjectId, status: "finalized" },
        { $set: { locked: true } },
      );
    } catch (e) {
      // non-blocking
      console.error("Quote lock failed:", e);
    }

    const d = booking.bookingDetails;

    // Decide finalTotal
    const totalAmount = Number(d.bookingAmount || 0);
    if (!totalAmount || totalAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Booking amount not set. Finalize quote first.",
      });
    }

    const approvedTotal = Number(
      d.finalTotal ?? d.currentTotalAmount ?? d.bookingAmount ?? 0,
    );
    d.finalTotal = approvedTotal > 0 ? approvedTotal : totalAmount;
    d.currentTotalAmount = d.finalTotal;

    // Payment init
    const firstInstallment = Math.round(d.finalTotal * 0.4);

    d.paymentStatus = "Unpaid";
    d.paidAmount = 0;
    d.amountYetToPay = d.finalTotal;

    d.firstPayment.status = "pending";
    d.firstPayment.amount = 0;
    d.firstPayment.method = "None";
    d.firstPayment.requestedAmount = firstInstallment;
    d.firstPayment.remaining = firstInstallment;
    d.firstPayment.prePayment = 0;

    // Build project dates (YYYY-MM-DD)
    const projectDate = Array.from({ length: Number(noOfDays) }, (_, i) =>
      moment(startDate).add(i, "days").format("YYYY-MM-DD"),
    );

    const firstDay = projectDate[0];

    // Business rule start time fixed to 10:30 AM
    booking.selectedSlot = booking.selectedSlot || {};
    booking.selectedSlot.slotDate = firstDay;
    booking.selectedSlot.slotTime = "10:30 AM";

    // Store projectStartDate as a Date (UTC instant representing 10:30 IST on
    // the booking day) — this is the actual project start.
    d.projectStartDate = buildAutoCancelAtUTC_1030IST(firstDay);
    // Pending-hiring auto-cancel fires at 12:00 PM IST the day BEFORE (#16).
    const autoCancelAt = buildHiringExpiryAtUTC(firstDay);

    // Booking status
    d.status = "Pending Hiring";
    d.startProject = true;
    d.isJobStarted = false;

    // Payment link
    const pay_type = "auto-pay";
    const paymentLinkUrl = `${redirectionUrl}${bookingId}/${Date.now()}/${pay_type}`;
    d.paymentLink = {
      url: paymentLinkUrl,
      isActive: true,
      providerRef: generateProviderRef(),
      installmentStage: "first",
    };

    // ✅ ONE final assignment only
    booking.assignedProfessional = booking.assignedProfessional || {};
    booking.assignedProfessional.hiring = {
      markedDate: new Date(),
      markedTime: moment().format("LT"),
      projectDate,
      noOfDay: Number(noOfDays),
      teamMember: (teamMembers || []).map((m) => ({
        memberId: m._id,
        memberName: m.name,
      })),
      quotationId: quotationObjectId,
      status: "active",
      autoCancelAt,
      backup,
    };

    // Carry leadId if missing
    if (!booking.leadId && quoteDoc.leadId) booking.leadId = quoteDoc.leadId;

    await booking.save();

    // WhatsApp #12 — booking payment link to the customer (best-effort).
    // {{1}} name, {{2}} start date, {{3}} total, {{4}} booking amount.
    // Pay Now = dynamic URL → homjee.com/<payment path>; Call PM = static phone.
    try {
      const c = booking?.customer || {};
      if (c.phone && booking?.serviceType === "house_painting") {
        // Suffix after homjee.com/ that reconstructs the payment page path.
        const payPath = String(paymentLinkUrl || "").replace(
          /^https?:\/\/[^/]+\//,
          "",
        );
        await sendWhatsAppTemplate(c.phone, "hp_booking_payment_link", {
          bodyParams: [
            c.name || "there",
            moment(firstDay).format("DD MMM YYYY"),
            String(d.finalTotal),
            String(firstInstallment),
          ],
          buttons: [{ type: "button", sub_type: "url", text: payPath }],
        });
      }
    } catch (err) {
      console.error("[markPendingHiring] WA payment link failed:", err?.message);
    }

    return res.json({
      success: true,
      message:
        "Booking updated to Pending Hiring. Payment link sent to customer.",
      bookingId,
      paymentLink: paymentLinkUrl,
      amountDue: firstInstallment,
      totalAmount: d.finalTotal,
    });
  } catch (err) {
    console.error("Error marking pending hiring:", err);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: err.message });
  }
};

exports.requestStartProjectOtp = async (req, res) => {
  // House painting
  try {
    const { bookingId } = req.params;

    const booking = await UserBooking.findById(bookingId);
    if (!booking)
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    const bookingStatus = booking.bookingDetails.status;

    const allowedStatuses = [
      "Confirmed", // house-painting survey start happens at Confirmed
      "Hired",
      "Rescheduled", // a rescheduled lead can still start its survey/job (#8)
      "Customer Cancelled",
      "Customer Unreachable",
    ];
    if (!allowedStatuses.includes(bookingStatus)) {
      return res.status(400).json({
        success: false,
        message:
          "Only 'Hired', 'Customer Cancelled', or 'Customer Unreachable' bookings can request to start project [requestStartProjectOtp]",
      });
    }

    // One-at-a-time guard (#11): block the start BEFORE sending the Booking ID
    // to the customer if this vendor already has an active survey/job. The app
    // shows a popup from this 409 instead of opening the Booking ID step, so
    // no Booking ID WhatsApp is sent for a blocked attempt.
    const isHP =
      (booking.service || []).some(
        (s) =>
          s.category?.toLowerCase().includes("paint") ||
          s.serviceName?.toLowerCase().includes("paint"),
      ) || booking.serviceType === "house_painting";
    const startVendorId = String(
      req.body?.vendorId ||
        booking?.assignedProfessional?.professionalId ||
        "",
    );
    if (startVendorId) {
      const activeStatus = isHP ? "Survey Ongoing" : "Job Ongoing";
      const existingActive = await UserBooking.findOne({
        _id: { $ne: bookingId },
        "assignedProfessional.professionalId": startVendorId,
        "bookingDetails.status": activeStatus,
      }).lean();
      if (existingActive) {
        return res.status(409).json({
          success: false,
          code: "ACTIVE_JOB_IN_PROGRESS",
          message: isHP
            ? "An active survey is currently in progress. Please complete or close the ongoing survey before initiating a new one."
            : "An active job is currently in progress. Please complete or close the ongoing job before initiating a new one.",
        });
      }
    }

    // if (bookingStatus !== "Hired" ) {
    //   return res.status(400).json({
    //     success: false,
    //     message: "Only 'Hired' bookings can request to start project [requestStartProjectOtp]",
    //   });
    // }

    // Booking-ID start flow (replaces the random OTP). WhatsApp rejects any
    // custom template that carries a shareable code, and the login-OTP auth
    // template literally says "do not share" — wrong for a code the customer
    // MUST read out to the on-site team. So the shared code is the booking's
    // own Booking ID (bookingDetails.booking_id), sent in an approved Utility
    // template. Verification compares the entered value against booking_id.
    const name = booking?.customer?.name || "there";
    let bookingCode = booking?.bookingDetails?.booking_id;
    // Safety net: leads created before booking_id existed — mint one now so
    // the start flow always has a code to verify against.
    if (!bookingCode) {
      bookingCode = generateBookingId();
      booking.bookingDetails.booking_id = bookingCode;
    }
    booking.bookingDetails.startProjectRequestedAt = new Date();
    await booking.save();

    // Pick the approved template: DC job vs HP survey (Confirmed) vs HP
    // project (Hired). All three take {{1}} name, {{2}} Booking ID.
    let templateName;
    if (booking.serviceType === "deep_cleaning") {
      templateName = "dc_start_job_bookingid_v4";
    } else if (bookingStatus === "Hired") {
      templateName = "hp_start_project_bookingid_v3";
    } else {
      templateName = "hp_start_survey_bookingid";
    }

    // Send the Booking ID to the CUSTOMER's WhatsApp (best-effort; a WhatsApp
    // hiccup never blocks the flow — the Booking ID is already on the booking).
    const customerPhone = booking?.customer?.phone;
    let wa = { sent: false, reason: "no_customer_phone" };
    if (customerPhone) {
      wa = await sendWhatsAppTemplate(customerPhone, templateName, {
        bodyParams: [name, bookingCode],
      });
    }
    console.log(
      `[start-project] booking ${bookingId} → ${customerPhone} | template:${templateName} | whatsapp:${wa.sent}`,
    );

    res.json({
      success: true,
      message: "Booking ID sent to customer. Await verification to start.",
      whatsappSent: wa.sent,
      // Booking ID returned only while AUTH_DEBUG_OTP=true (testing).
      ...(process.env.AUTH_DEBUG_OTP === "true" ? { bookingCode } : {}),
    });
  } catch (err) {
    console.error("Error requesting start-project OTP:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// House painting
exports.verifyStartProjectOtp = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { otp } = req.body;

    const booking = await UserBooking.findById(bookingId);
    if (!booking)
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });

    const details = booking.bookingDetails;
    const allowedStatuses = [
      "Confirmed", // house-painting survey start happens at Confirmed
      "Hired",
      "Rescheduled", // a rescheduled lead can still start its survey/job (#8)
      "Customer Cancelled",
      "Customer Unreachable",
    ];

    if (!allowedStatuses.includes(details.status)) {
      return res.status(400).json({
        success: false,
        message:
          "Only 'Hired', 'Customer Cancelled', or 'Customer Unreachable' bookings can start project [verifyStartProjectOtp]",
      });
    }

    // if (details.status !== "Hired") {
    //   return res.status(400).json({
    //     success: false,
    //     message: "Booking must be 'Hired' to start project",
    //   });
    // }

    // Verify the value the customer read out to the team against the booking's
    // own Booking ID (bookingDetails.booking_id) — see requestStartProjectOtp.
    // Normalise (strip spaces/hyphens, uppercase) and accept either the full
    // ID or its trailing digits so "HJ-20251120-1234" or "1234" both work.
    const expected = String(details.booking_id || "")
      .toUpperCase()
      .replace(/[\s-]/g, "");
    const entered = String(otp || "").toUpperCase().replace(/[\s-]/g, "");
    if (!expected) {
      return res
        .status(400)
        .json({ success: false, message: "No Booking ID found for this booking." });
    }
    const isValid =
      entered === expected ||
      (entered.length >= 4 && entered === expected.slice(-4));
    if (!isValid) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Booking ID" });
    }

    // ✅ ONLY: Start the job
    details.status = "Project Ongoing";
    details.isJobStarted = true;

    details.startProjectApprovedAt = new Date();

    if (booking.assignedProfessional) {
      booking.assignedProfessional.startedDate = new Date();
      booking.assignedProfessional.startedTime = moment().format("LT");
    }

    // Clear OTP
    details.startProjectOtp = undefined;
    details.startProjectOtpExpiry = undefined;

    // ✅ DO NOT generate any payment link here

    await booking.save();

    res.json({
      success: true,
      message:
        "Project started successfully. Status updated to 'Project Ongoing'.",
      bookingId: booking._id,
      status: "Project Ongoing",
    });
  } catch (err) {
    console.error("Error verifying start-project OTP:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// HOUSE PAINTING - SECOND PAYMENT REQUESTED - LINK SENT
exports.requestSecondPayment = async (req, res) => {
  try {
    const { bookingId } = req.params;

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const d = booking.bookingDetails;

    // 🔒 Must be "Project Ongoing"
    if (d.status !== "Project Ongoing") {
      return res.status(400).json({
        success: false,
        message: "Can only request 2nd payment during 'Project Ongoing'",
      });
    }

    // 🔒 Service must be house_painting (deep cleaning doesn't have second payment)
    if (booking.serviceType !== "house_painting") {
      return res.status(400).json({
        success: false,
        message: "Second payment only applies to House Painting jobs",
      });
    }

    // 🔒 Block if there's a PENDING price change
    const hasPendingPriceChange = d.priceChanges.some(
      (change) => change.status === "pending",
    );
    if (hasPendingPriceChange) {
      return res.status(400).json({
        success: false,
        message:
          "Pending price approval. Please approve or reject the edited amount first.",
      });
    }

    // 🔒 First payment must be PAID
    if (d.firstPayment.status !== "paid") {
      return res.status(400).json({
        success: false,
        message:
          "First payment must be completed before requesting second payment",
      });
    }

    // 🔒 Second payment must NOT already be paid
    if (d.secondPayment.status === "paid") {
      return res.status(400).json({
        success: false,
        message: "Second payment has already been completed",
      });
    }

    // 💰 Use finalTotal (which reflects latest approved price)
    const finalTotal = Number(d.finalTotal);
    if (!finalTotal || finalTotal <= 0) {
      return res.status(400).json({
        success: false,
        message: "Final total amount not set. Please finalize the quote first.",
      });
    }

    // 🧮 Calculate 80% target and second installment
    const eightyTarget = Math.round(finalTotal * 0.8);
    const paidSoFar = Number(d.paidAmount || 0);
    const secondInstallment = Math.max(0, eightyTarget - paidSoFar);

    console.log("secondInstallment", secondInstallment);

    if (secondInstallment <= 0) {
      return res.status(400).json({
        success: false,
        message: "Second installment is not due (already paid or overpaid)",
      });
    }

    // ✅ Update second payment milestone...........
    d.secondPayment.status = "pending";
    d.secondPayment.amount = 0; //secondInstallment
    // presever installment amt
    d.secondPayment.requestedAmount = secondInstallment;
    d.secondPayment.remaining = secondInstallment;
    // ......................................
    // 🔗 Generate payment link
    const pay_type = "auto-pay";
    const paymentLinkUrl = `${redirectionUrl}${
      booking._id
    }/${Date.now()}/${pay_type}`;
    d.paymentLink = {
      url: paymentLinkUrl,
      isActive: true,
      providerRef: generateProviderRef(),
      installmentStage: "second",
    };

    // 🏷 Update legacy paymentStatus for compatibility (optional)
    d.paymentStatus = "Partial Payment";
    // Anchor for the 24h 2nd-partial reminder (#20 cron).
    d.secondPayment.requestedAt = new Date();

    await booking.save();

    // WhatsApp #19 — second partial payment link (best-effort).
    // {{1}} name, {{2}} total, {{3}} paid, {{4}} due now. Pay Now dynamic URL.
    try {
      const c = booking?.customer || {};
      if (c.phone && booking?.serviceType === "house_painting") {
        const payPath = String(paymentLinkUrl || "").replace(
          /^https?:\/\/[^/]+\//,
          "",
        );
        await sendWhatsAppTemplate(c.phone, "hp_second_partial_link", {
          bodyParams: [
            c.name || "there",
            String(finalTotal),
            String(paidSoFar),
            String(secondInstallment),
          ],
          buttons: [{ type: "button", sub_type: "url", text: payPath }],
        });
      }
    } catch (err) {
      console.error("[requestSecondPayment] WA link failed:", err?.message);
    }

    return res.json({
      success: true,
      message: "Second payment link generated.",
      paymentLink: paymentLinkUrl,
      amountDue: secondInstallment,
      finalTotal,
      paidSoFar,
      secondPaymentStatus: d.secondPayment.status,
    });
  } catch (err) {
    console.error("Error requesting second payment:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: err.message,
    });
  }
};

// HOUSE PAINTING, DEEP CLEANING - FINAL PAYMENT REQUESTED - LINK WILL SENT

exports.requestingFinalPaymentEndProject = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await UserBooking.findById(bookingId);

    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const details = booking.bookingDetails || (booking.bookingDetails = {});
    const serviceType = (booking.serviceType || "").toLowerCase();

    // ✅ Only allow ending if job is ongoing
    if (
      !["project ongoing", "job ongoing"].includes(
        String(details.status || "").toLowerCase(),
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Only 'Project Ongoing' bookings can be requested to end",
      });
    }

    // ✅ Payment validation logic
    const firstPaid = details.firstPayment?.status === "paid";
    const secondPaid = details.secondPayment?.status === "paid";

    if (serviceType === "deep_cleaning") {
      if (!firstPaid) {
        return res.status(400).json({
          success: false,
          message:
            "First payment must be completed before requesting final payment.",
        });
      }
    } else {
      if (!(firstPaid && secondPaid)) {
        return res.status(400).json({
          success: false,
          message:
            "At least 80% payment (First and Second installments) required before requesting to end job",
        });
      }
    }

    // ✅ Latest total
    const approvedPriceChange = details.priceChanges
      ?.filter((p) => p.status === "approved")
      .slice(-1)[0];

    const totalExpected =
      Number(approvedPriceChange?.proposedTotal) ||
      Number(details.finalTotal) ||
      Number(details.currentTotalAmount) ||
      Number(details.bookingAmount) ||
      0;

    if (!(totalExpected > 0)) {
      return res.status(400).json({
        success: false,
        message: "Final total not set. Cannot generate final payment link.",
      });
    }

    // ✅ Ensure milestone objects
    details.firstPayment = details.firstPayment || {};
    details.secondPayment = details.secondPayment || {};
    details.finalPayment = details.finalPayment || {};

    const firstReq = Number(details.firstPayment.requestedAmount || 0);
    const secondReq = Number(details.secondPayment.requestedAmount || 0);

    // ✅ Preserve prePayment already collected
    const pre = Number(details.finalPayment.prePayment || 0);

    // ✅ Preserve original final release target
    const finalTarget = Math.max(0, totalExpected - firstReq - secondReq);

    // ✅ Amount customer should pay now
    const amountDue = Math.max(0, finalTarget - pre);

    // ✅ Set finalPayment fields (do NOT overwrite requestedAmount to reduced value)
    details.finalPayment.requestedAmount = finalTarget; // e.g., 2543 (fixed)
    details.finalPayment.prePayment = pre; // e.g., 3
    details.finalPayment.amount = 0; // Number(details.finalPayment.amount || 0); // paid in final stage (usually 0)
    details.finalPayment.remaining = amountDue; // e.g., 2540
    // details.finalPayment.status = amountDue === 0 ? "paid" : "pending";
    details.finalPayment.status = pre === 0 ? "pending" : "partial";

    details.jobEndRequestedAt = new Date();

    // ✅ If already covered by prePayment, finish immediately
    if (amountDue === 0) {
      details.paymentStatus = "Paid";
      details.status = "Project Completed";
      details.jobEndedAt = details.jobEndedAt || new Date();

      await booking.save();

      return res.json({
        success: true,
        message:
          "Final payment already covered by prePayment. Job marked completed.",
        bookingId: booking._id,
        totalExpected,
        finalTarget,
        prePayment: pre,
        amountDue,
        status: details.status,
        paymentStatus: details.paymentStatus,
        finalPayment: details.finalPayment,
      });
    }

    // ✅ Generate payment link
    const pay_type = "auto-pay";
    const paymentLinkUrl = `${redirectionUrl}${
      booking._id
    }/${Date.now()}/${pay_type}`;

    details.paymentLink = {
      url: paymentLinkUrl,
      isActive: true,
      providerRef: generateProviderRef(),
      installmentStage: "final",
    };

    // ✅ Update status and payment status
    details.paymentStatus = "Waiting for final payment";
    details.status = "Waiting for final payment";

    await booking.save();

    // WhatsApp final payment link on End Job (best-effort). HP #23 and DC #11
    // share the same 4 vars + Pay Now dynamic URL button.
    try {
      const c = booking?.customer || {};
      const st = booking?.serviceType;
      const finalTpl =
        st === "house_painting"
          ? "hp_final_payment_link"
          : st === "deep_cleaning"
            ? "dc_final_payment_link"
            : null;
      if (finalTpl && c.phone) {
        const payPath = String(paymentLinkUrl || "").replace(
          /^https?:\/\/[^/]+\//,
          "",
        );
        await sendWhatsAppTemplate(c.phone, finalTpl, {
          bodyParams: [
            c.name || "there",
            String(totalExpected),
            String(details.paidAmount || 0),
            String(amountDue),
          ],
          buttons: [{ type: "button", sub_type: "url", text: payPath }],
        });
      }
    } catch (err) {
      console.error("[endJob] WA final payment link failed:", err?.message);
    }

    return res.json({
      success: true,
      message:
        "Final payment link generated. Awaiting customer payment to complete job.",
      bookingId: booking._id,
      status: details.status,
      paymentStatus: details.paymentStatus,
      paymentLink: paymentLinkUrl,
      amountDue, // ✅ customer pays this (2540)
      finalTarget, // ✅ preserved original (2543)
      prePayment: pre,
      finalPayment: details.finalPayment,
      serviceType,
    });
  } catch (err) {
    console.error("Error requesting job end:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: err.message,
    });
  }
};

exports.makePayment = async (req, res) => {
  try {
    const {
      bookingId,
      paymentMethod, // "Cash" | "Card" | "UPI" | "Wallet" | "Razorpay"
      paidAmount,
      providerRef, // for Razorpay: order_id
      installmentStage,

      // Razorpay success payload
      razorpayPaymentId,
      razorpaySignature,
    } = req.body;

    if (!bookingId || !paymentMethod || paidAmount == null) {
      return res.status(400).json({
        success: false,
        message: "bookingId, paymentMethod, and paidAmount are required",
      });
    }

    const validPaymentMethods = ["Cash", "Card", "UPI", "Wallet", "Razorpay"];
    if (!validPaymentMethods.includes(String(paymentMethod))) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payment method" });
    }

    const amount = Number(paidAmount);
    if (!(amount > 0)) {
      return res.status(400).json({
        success: false,
        message: "Paid amount must be greater than zero",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const d = booking.bookingDetails;
    if (!d) {
      return res
        .status(400)
        .json({ success: false, message: "bookingDetails missing" });
    }

    const serviceType = getServiceTypeFromBooking(booking);
    const serviceNorm = String(serviceType || "").toLowerCase();

    // ---------- finalTotal ----------
    let finalTotal = Number(d.finalTotal || 0);
    if (!(finalTotal > 0)) {
      return res.status(400).json({
        success: false,
        message: "Final total not set. Finalize quote first.",
      });
    }

    // ---------- Ensure milestone objects ----------
    d.firstPayment = ensureMilestoneDefaults(d.firstPayment || {});
    d.secondPayment = ensureMilestoneDefaults(d.secondPayment || {});
    d.finalPayment = ensureMilestoneDefaults(d.finalPayment || {});

    // ---------- Determine stage ----------
    let stage = null;

    // Deep cleaning: always final
    if (serviceNorm === "deep_cleaning") {
      stage = "final";
    } else {
      // House painting stages: first/second/final (your existing normalizeStage)
      // NOTE: for Razorpay init call you will send installmentStage from frontend
      if (installmentStage)
        stage = normalizeStage(installmentStage, serviceType, d);
      else if (d.paymentLink?.isActive && d.paymentLink?.installmentStage)
        stage = normalizeStage(d.paymentLink.installmentStage, serviceType, d);
      else stage = normalizeStage(null, serviceType, d);
    }

    if (!stage) {
      return res.status(400).json({
        success: false,
        message: "installmentStage is required for this payment.",
      });
    }

    const instKey =
      stage === "first"
        ? "firstPayment"
        : stage === "second"
          ? "secondPayment"
          : "finalPayment";

    // ✅ If requestedAmount not set yet (customer paying via link before admin sets it),
    // bootstrap it from the amount the customer is paying so the guards below pass.
    // This handles the Razorpay customer-facing flow where the customer pays directly.
    if (!(Number(d[instKey]?.requestedAmount) > 0)) {
      d[instKey].requestedAmount = amount;
    }

    const requestedAmt = Number(d[instKey]?.requestedAmount || 0);

    // ---------- Safe activate ----------
    const safeActivate = (milestone) => {
      const reqAmt = Number(milestone.requestedAmount || 0);
      const paidSoFar =
        Number(milestone.amount || 0) + Number(milestone.prePayment || 0);
      milestone.remaining = Math.max(0, reqAmt - paidSoFar);

      if (reqAmt <= 0) milestone.status = "pending";
      else if (paidSoFar <= 0) milestone.status = "pending";
      else if (milestone.remaining === 0) milestone.status = "paid";
      else milestone.status = "partial";
    };

    safeActivate(d[instKey]);

    // ---------- Due cap ----------
    const installmentDue = Number(d[instKey]?.remaining || 0);
    if (!(installmentDue > 0)) {
      return res.status(400).json({
        success: false,
        message: `No payable amount found for ${stage} installment.`,
        stage,
        installmentDue,
        milestone: d[instKey],
      });
    }

    if (amount > installmentDue) {
      return res.status(400).json({
        success: false,
        message: `Paid amount cannot exceed remaining for ${stage} installment (${installmentDue}).`,
      });
    }

    // ---------- Booking-level cap ----------
    const currentPaid = Number(d.paidAmount || 0);
    const bookingRemaining = Math.max(0, finalTotal - currentPaid);
    if (amount > bookingRemaining) {
      return res.status(400).json({
        success: false,
        message: "Paid amount cannot exceed remaining balance",
      });
    }

    // ============================================================
    // ✅ RAZORPAY MODE (2-step in the same API)
    // ============================================================
    if (String(paymentMethod) === "Razorpay") {
      // STEP 1: Create order if payment success payload not provided yet
      const isVerifyCall = !!(
        providerRef &&
        razorpayPaymentId &&
        razorpaySignature
      );

      if (!isVerifyCall) {
        // Create Razorpay order
        const receipt = makeShortReceipt(bookingId, stage);
        const purpose = getPurpose(serviceNorm, stage);

        const rzpClient = getRazorpayClient();
        let order;
        try {
          order = await rzpClient.orders.create({
            amount: Math.round(amount * 100),
            currency: "INR",
            receipt, // ✅ <=40 now
            notes: {
              bookingId: String(bookingId),
              installmentStage: stage,
              purpose,
            },
          });
        } catch (e) {
          console.error("Razorpay order create failed:", e?.error || e);
          return res.status(400).json({
            success: false,
            message: "Razorpay order creation failed",
            razorpay: e?.error || e?.message || "unknown_error",
          });
        }

        // store active link
        d.paymentLink = d.paymentLink || {};
        d.paymentLink.isActive = true;
        d.paymentLink.provider = "razorpay";
        d.paymentLink.providerRef = order.id; // ✅ THIS is your idempotency key
        d.paymentLink.installmentStage = stage;
        d.paymentLink.amount = amount;
        d.paymentLink.createdAt = new Date();

        booking.markModified("bookingDetails");
        await booking.save();

        return res.json({
          success: true,
          message: "Razorpay order created",
          action: "PAYMENT_ORDER_CREATED",
          bookingId: booking._id,
          installmentStage: stage,
          razorpayOrder: {
            keyId: process.env.RAZORPAY_KEY_ID,
            orderId: order.id,
            amount: amount, // rupees
            currency: "INR",
            purpose,
          },
          paymentLink: d.paymentLink,
        });
      }

      // STEP 2: Verify payment
      const ok = verifyRazorpaySignature({
        orderId: providerRef,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature,
      });

      if (!ok) {
        return res.status(400).json({
          success: false,
          message: "Razorpay signature verification failed",
        });
      }

      // OPTIONAL: ensure the orderId matches active paymentLink (recommended)
      if (
        d.paymentLink?.providerRef &&
        d.paymentLink.providerRef !== providerRef
      ) {
        return res.status(400).json({
          success: false,
          message: "Order mismatch for this booking/payment link.",
        });
      }
    }

    // ============================================================
    // ✅ IDEMPOTENCY (for Razorpay: providerRef = order_id)
    // ============================================================
    if (providerRef) {
      booking.payments = booking.payments || [];
      const already = booking.payments.some(
        (p) => p.providerRef === providerRef,
      );
      if (already) {
        return res.status(200).json({
          success: true,
          message: "Payment already recorded (idempotent).",
          bookingId: booking._id,
          bookingDetails: d,
        });
      }
    }

    const ledgerMethod =
      String(paymentMethod) === "Razorpay" ? "UPI" : String(paymentMethod); // or "Card"

    // ✅ Keep gateway info separately (optional, but recommended)
    const gateway = String(paymentMethod) === "Razorpay" ? "Razorpay" : "";

    // ============================================================
    // ✅ EXISTING LEDGER UPDATE (same as your code)
    // ============================================================
    d.paymentMethod = String(ledgerMethod);
    d.paidAmount = currentPaid + amount;

    booking.payments = booking.payments || [];
    booking.payments.push({
      at: new Date(),
      method: ledgerMethod,
      amount,
      providerRef: providerRef || undefined,
      installment: stage,
      razorpayPaymentId: razorpayPaymentId || undefined,
      purpose: stage,
    });

    // deactivate link because payment is recorded
    if (d.paymentLink?.isActive) d.paymentLink.isActive = false;

    const prevFirstStatus = String(d.firstPayment?.status || "pending");

    const { prevFinalStatus } = resyncMilestonesFromLedger(
      d,
      ledgerMethod,
      serviceType,
    );

    // Clear backup once FIRST payment is confirmed paid
    try {
      const firstNowPaid =
        String(d.firstPayment?.status || "pending") === "paid";
      const firstJustPaidNow = prevFirstStatus !== "paid" && firstNowPaid;

      if (firstJustPaidNow) {
        if (booking?.assignedProfessional?.hiring?.backup) {
          booking.assignedProfessional.hiring.backup = null;
          booking.markModified("assignedProfessional");
        }
        if (d?.assignedProfessional?.hiring?.backup) {
          d.assignedProfessional.hiring.backup = null;
          booking.markModified("bookingDetails");
        }
      }
    } catch (e) {
      console.log("clear backup error:", e);
    }

    syncDerivedFields(d, finalTotal);

    const finalIsExactlyPaid = isStageExactlyPaid(d.finalPayment);
    const finalJustPaidNow = prevFinalStatus !== "paid" && finalIsExactlyPaid;

    if (finalJustPaidNow) {
      d.paymentStatus = "Paid";
      if (
        [
          "Waiting for final payment",
          "Project Ongoing",
          "Job Ongoing",
        ].includes(String(d.status))
      ) {
        d.status = "Project Completed";
        d.jobEndedAt = d.jobEndedAt || new Date();
      }
    } else {
      const ratio = finalTotal > 0 ? Number(d.paidAmount || 0) / finalTotal : 0;
      d.paymentStatus =
        ratio >= 0.799 ? "Partially Completed" : "Partial Payment";
      const statusNorm = (d.status || "").trim().toLowerCase();
      if (["pending hiring", "pending"].includes(statusNorm))
        d.status = "Hired";
    }

    booking.isEnquiry = false;

    finalizeIfFullyPaid({ booking, bookingId, finalTotal });

    booking.markModified("bookingDetails");
    booking.markModified("payments");
    await booking.save();

    // vendor notification block remains same
    try {
      const assigned = isAssignedToVendor(booking);
      if (assigned) {
        const isDeepCleaning = serviceNorm === "deep_cleaning";
        const shouldSkipForDeepCleaning =
          isDeepCleaning && String(stage) === "first"; // keep your logic
        if (!shouldSkipForDeepCleaning) {
          await storeVendorPaymentNotification({
            vendorId: booking.assignedProfessional?.professionalId,
            booking,
            stage,
            amount,
            method: d.paymentMethod,
            providerRef: providerRef,
          });
        }
      }
    } catch (e) {
      console.log("payment notification block error:", e);
    }

    return res.json({
      success: true,
      message: finalJustPaidNow
        ? "Final payment completed. Job marked as ended."
        : "Payment received.",
      bookingId: booking._id,
      finalTotal,
      totalPaid: d.paidAmount,
      remainingAmount: Math.max(0, finalTotal - d.paidAmount),
      status: d.status,
      paymentStatus: d.paymentStatus,
      firstPayment: d.firstPayment,
      secondPayment: d.secondPayment,
      finalPayment: d.finalPayment,
      paymentLink: d.paymentLink,
      finalJustPaidNow,
    });
  } catch (err) {
    console.error("makePayment error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error while processing payment",
      error: err.message,
    });
  }
};

// comment out beucase no payment gateway intergrated
// exports.makePayment = async (req, res) => {
//   try {
//     const {
//       bookingId,
//       paymentMethod,
//       paidAmount,
//       providerRef,
//       installmentStage,
//     } = req.body;

//     if (!bookingId || !paymentMethod || paidAmount == null) {
//       return res.status(400).json({
//         success: false,
//         message: "bookingId, paymentMethod, and paidAmount are required",
//       });
//     }

//     const validPaymentMethods = ["Cash", "Card", "UPI", "Wallet"];
//     if (!validPaymentMethods.includes(String(paymentMethod))) {
//       return res
//         .status(400)
//         .json({ success: false, message: "Invalid payment method" });
//     }

//     const amount = Number(paidAmount);
//     if (!(amount > 0)) {
//       return res.status(400).json({
//         success: false,
//         message: "Paid amount must be greater than zero",
//       });
//     }

//     const booking = await UserBooking.findById(bookingId);
//     if (!booking) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found" });
//     }

//     const d = booking.bookingDetails;
//     if (!d) {
//       return res
//         .status(400)
//         .json({ success: false, message: "bookingDetails missing" });
//     }

//     // ✅ IMPORTANT: providerRef must be unique per payment (razorpay_order_id)
//     // If you keep razorpay_order_xyz for all, idempotency will block updates.
//     if (providerRef) {
//       booking.payments = booking.payments || [];
//       d.paymentLink.providerRef = providerRef;
//       const already = booking.payments.some(
//         (p) => p.providerRef === providerRef,
//       );
//       if (already) {
//         // Return current state (do NOT mutate again)
//         return res.status(200).json({
//           success: true,
//           message: "Payment already recorded (idempotent).",
//           bookingId: booking._id,
//           bookingDetails: d,
//         });
//       }
//     }

//     const serviceType = getServiceTypeFromBooking(booking);
//     const isDeepCleaningSvc =
//       String(serviceType).toLowerCase() === "deep_cleaning";

//     // ---------- finalTotal ----------
//     let finalTotal = Number(d.finalTotal || 0);
//     if (!(finalTotal > 0)) {
//       return res.status(400).json({
//         success: false,
//         message: "Final total not set. Finalize quote first.",
//       });
//     }

//     // ---------- Ensure milestone objects ----------
//     d.firstPayment = ensureMilestoneDefaults(d.firstPayment || {});
//     d.secondPayment = ensureMilestoneDefaults(d.secondPayment || {});
//     d.finalPayment = ensureMilestoneDefaults(d.finalPayment || {});

//     // ---------- Determine stage ----------
//     let stage = null;

//     // 1) Strongest: gateway callback reference matches current link
//     if (
//       providerRef &&
//       d.paymentLink?.providerRef &&
//       d.paymentLink.providerRef === providerRef
//     ) {
//       stage = normalizeStage(d.paymentLink.installmentStage, serviceType, d);
//     }
//     // 2) Website caller may send installmentStage (ok)
//     else if (installmentStage) {
//       stage = normalizeStage(installmentStage, serviceType, d);
//     }
//     // 3) Active link stage
//     else if (d.paymentLink?.isActive && d.paymentLink?.installmentStage) {
//       stage = normalizeStage(d.paymentLink.installmentStage, serviceType, d);
//     }
//     // 4) Fallback derive
//     else {
//       stage = normalizeStage(null, serviceType, d);
//     }

//     if (!stage) {
//       return res.status(400).json({
//         success: false,
//         message: "installmentStage is required for this payment.",
//       });
//     }

//     // ---------- Stage key ----------
//     const instKey =
//       stage === "first"
//         ? "firstPayment"
//         : stage === "second"
//           ? "secondPayment"
//           : "finalPayment";

//     // ✅ BLOCK paying any stage that is not requested yet
//     const requestedAmt = Number(d[instKey]?.requestedAmount || 0);
//     if (!(requestedAmt > 0)) {
//       return res.status(400).json({
//         success: false,
//         message: `${stage} payment is not requested yet.`,
//         stage,
//         requestedAmount: requestedAmt,
//       });
//     }

//     // ---------- Safe activate (does NOT wipe requestedAmount to 0) ----------
//     const safeActivate = (milestone) => {
//       const reqAmt = Number(milestone.requestedAmount || 0);
//       const paidSoFar =
//         Number(milestone.amount || 0) + Number(milestone.prePayment || 0);
//       milestone.remaining = Math.max(0, reqAmt - paidSoFar);

//       // status consistency
//       if (reqAmt <= 0) milestone.status = "pending";
//       else if (paidSoFar <= 0) milestone.status = "pending";
//       else if (milestone.remaining === 0) milestone.status = "paid";
//       else milestone.status = "partial";
//     };

//     safeActivate(d[instKey]);

//     // ---------- Due cap ----------
//     const installmentDue = Number(d[instKey]?.remaining || 0);
//     if (!(installmentDue > 0)) {
//       return res.status(400).json({
//         success: false,
//         message: `No payable amount found for ${stage} installment.`,
//         stage,
//         installmentDue,
//         milestone: d[instKey],
//       });
//     }

//     if (amount > installmentDue) {
//       return res.status(400).json({
//         success: false,
//         message: `Paid amount cannot exceed remaining for ${stage} installment (${installmentDue}).`,
//       });
//     }

//     // ---------- Booking-level cap ----------
//     const currentPaid = Number(d.paidAmount || 0);
//     const bookingRemaining = Math.max(0, finalTotal - currentPaid);
//     if (amount > bookingRemaining) {
//       return res.status(400).json({
//         success: false,
//         message: "Paid amount cannot exceed remaining balance",
//       });
//     }

//     // ---------- Apply payment ----------
//     d.paymentMethod = String(paymentMethod);
//     d.paidAmount = currentPaid + amount;

//     // log payment
//     booking.payments = booking.payments || [];
//     booking.payments.push({
//       at: new Date(),
//       method: d.paymentMethod,
//       amount,
//       providerRef: providerRef || undefined,
//       installment: stage,
//     });

//     // ✅ deactivate link because payment is recorded
//     if (d.paymentLink?.isActive) d.paymentLink.isActive = false;

//     // making backup empty
//     const prevFirstStatus = String(d.firstPayment?.status || "pending");

//     // ✅ Resync milestones from ledger (your function)
//     const { prevFinalStatus } = resyncMilestonesFromLedger(
//       d,
//       d.paymentMethod,
//       serviceType,
//     );
//     // Clear hiring backup once FIRST payment is confirmed paid
//     try {
//       const firstNowPaid = String(d.firstPayment?.status || "pending") === "paid";
//       const firstJustPaidNow = prevFirstStatus !== "paid" && firstNowPaid;

//       if (firstJustPaidNow) {
//         // if your structure is booking.assignedProfessional.hiring.backup
//         if (booking?.assignedProfessional?.hiring?.backup) {
//           booking.assignedProfessional.hiring.backup = null; // or {} based on your schema
//           booking.markModified("assignedProfessional");
//         }

//         // if your structure is booking.bookingDetails.assignedProfessional.hiring.backup
//         if (d?.assignedProfessional?.hiring?.backup) {
//           d.assignedProfessional.hiring.backup = null; // or {}
//           booking.markModified("bookingDetails");
//         }
//       }
//     } catch (e) {
//       console.log("clear backup error:", e);
//     }

//     // derived fields (your function)
//     syncDerivedFields(d, finalTotal);

//     // mark job hired etc (your existing logic)
//     const finalIsExactlyPaid = isStageExactlyPaid(d.finalPayment);
//     const finalJustPaidNow = prevFinalStatus !== "paid" && finalIsExactlyPaid;

//     if (finalJustPaidNow) {
//       d.paymentStatus = "Paid";
//       if (
//         [
//           "Waiting for final payment",
//           "Project Ongoing",
//           "Job Ongoing",
//         ].includes(String(d.status))
//       ) {
//         d.status = "Project Completed";
//         d.jobEndedAt = d.jobEndedAt || new Date();
//       }
//     } else {
//       const ratio = finalTotal > 0 ? Number(d.paidAmount || 0) / finalTotal : 0;
//       d.paymentStatus =
//         ratio >= 0.799 ? "Partially Completed" : "Partial Payment";
//       const statusNorm = (d.status || "").trim().toLowerCase();
//       if (["pending hiring", "pending"].includes(statusNorm))
//         d.status = "Hired";
//     }

//     booking.isEnquiry = false;

//     finalizeIfFullyPaid({ booking, bookingId, finalTotal });

//     // ✅ Force nested save (fixes “API hits but DB not updated” cases)
//     booking.markModified("bookingDetails");
//     booking.markModified("payments");

//     await booking.save();

//     try {
//       const assigned = isAssignedToVendor(booking);

//       if (assigned) {
//         const isDeepCleaning =
//           String(serviceType).toLowerCase() === "deep_cleaning";

//         const shouldSkipForDeepCleaning =
//           isDeepCleaning && String(stage) === "first";

//         if (!shouldSkipForDeepCleaning) {
//           await storeVendorPaymentNotification({
//             vendorId: booking.assignedProfessional?.professionalId, // ✅ your booking vendorId
//             booking,
//             stage,
//             amount,
//             method: d.paymentMethod,
//             providerRef: providerRef
//           });
//         }
//       }
//     } catch (e) {
//       console.log("payment notification block error:", e);
//     }

//     return res.json({
//       success: true,
//       message: finalJustPaidNow
//         ? "Final payment completed. Job marked as ended."
//         : "Payment received.",
//       bookingId: booking._id,
//       finalTotal,
//       totalPaid: d.paidAmount,
//       remainingAmount: Math.max(0, finalTotal - d.paidAmount),
//       status: d.status,
//       paymentStatus: d.paymentStatus,
//       firstPayment: d.firstPayment,
//       secondPayment: d.secondPayment,
//       finalPayment: d.finalPayment,
//       paymentLink: d.paymentLink,
//       finalJustPaidNow,
//     });
//   } catch (err) {
//     console.error("makePayment error:", err);
//     return res.status(500).json({
//       success: false,
//       message: "Server error while processing payment",
//       error: err.message,
//     });
//   }
// };

exports.updateManualPayment = async (req, res) => {
  try {
    const {
      bookingId,
      paymentMethod,
      paidAmount,
      providerRef,
      isAdditionalAmount,
    } = req.body;

    if (!bookingId || !paymentMethod || paidAmount == null) {
      return res.status(400).json({
        success: false,
        message: "bookingId, paymentMethod, and paidAmount are required",
      });
    }

    const validPaymentMethods = ["Cash", "Card", "UPI", "Wallet"];
    if (!validPaymentMethods.includes(String(paymentMethod))) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment method",
      });
    }

    const currentPaid = Number(paidAmount || 0);
    if (!(currentPaid > 0)) {
      return res.status(400).json({
        success: false,
        message: "paidAmount must be greater than 0",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    const serviceType = getServiceTypeFromBooking(booking);
    const isDeepCleaning =
      String(serviceType).toLowerCase() === "deep_cleaning";

    const d = booking.bookingDetails || (booking.bookingDetails = {});
    const finalTotal = Number(d.finalTotal || 0);

    // ensureInstallmentTargets(d, finalTotal, serviceType);

    // const stage = normalizeStage(
    //   req.body.installmentStage, serviceType, d
    // );
    // activateInstallmentStage(d, stage);
    ensureInstallmentTargets(d, finalTotal, serviceType);
    const stage = normalizeStage(req.body.installmentStage, serviceType, d);

    // #8 — A second / final payment (cash OR online) can only be collected once
    // the VENDOR has explicitly requested it. We must check the stage's
    // requestedAmount BEFORE activateInstallmentStage(), because that call
    // auto-fills requestedAmount from the plan target — which let admin process
    // (e.g.) the final payment in cash with no vendor request, prematurely
    // hiding the "End Job" button and stranding the lead in "Project Ongoing".
    // The booking / first payment needs no request.
    const stageKeyPre =
      stage === "first"
        ? "firstPayment"
        : stage === "second"
          ? "secondPayment"
          : "finalPayment";
    const preRequested = Number(d[stageKeyPre]?.requestedAmount || 0);
    if (stage !== "first" && !(preRequested > 0)) {
      return res.status(400).json({
        success: false,
        message:
          "The vendor has not requested this payment yet. Ask the vendor to request the next payment before collecting it.",
      });
    }

    activateInstallmentStage(d, stage);

    // ✅ stage due lock
    const key =
      stage === "first"
        ? "firstPayment"
        : stage === "second"
          ? "secondPayment"
          : "finalPayment";
    const due = Number(d[key]?.remaining || 0);
    if (!(due > 0)) {
      return res.status(400).json({
        success: false,
        message: `No payable amount found for ${stage} installment.`,
      });
    }

    if (currentPaid > due) {
      return res.status(400).json({
        success: false,
        message: `Paid amount cannot exceed remaining for ${stage} installment (${due}).`,
      });
    }
    // ---------- BOOKING-LEVEL NUMBERS (BEFORE THIS PAYMENT) ----------
    const existingPaid = Number(d.paidAmount || 0);
    const prevAmountYetToPay = Number(d.amountYetToPay || 0);

    if (currentPaid > prevAmountYetToPay) {
      return res.status(400).json({
        success: false,
        message: `Amount exceeds total pending amount (${prevAmountYetToPay})`,
      });
    }

    // ---------- Helpers ----------
    const disablePaymentLinkIfFullyPaid = () => {
      if (Number(d.amountYetToPay || 0) === 0 && d.paymentLink?.isActive) {
        d.paymentLink.isActive = false;
      }
    };

    const logPayment = (note) => {
      booking.payments = booking.payments || [];
      booking.payments.push({
        at: new Date(),
        method: String(paymentMethod),
        amount: currentPaid,
        providerRef: providerRef || undefined,
        ...(note ? { note } : {}),
        installment: stage || undefined,
      });
    };

    const updateBookingLevel = () => {
      d.paidAmount = existingPaid + currentPaid;
      d.paymentMethod = String(paymentMethod);

      const remainingBookingAmount = Math.max(
        0,
        prevAmountYetToPay - currentPaid,
      );
      d.amountYetToPay = remainingBookingAmount;

      d.paymentStatus =
        remainingBookingAmount === 0 ? "Paid" : "Partial Payment";

      disablePaymentLinkIfFullyPaid();
      return remainingBookingAmount;
    };

    // ✅ amount = paid so far, prePayment = extra collected, requestedAmount = target
    const syncMilestone = (m) => {
      const req = Number(m.requestedAmount || 0);
      const amt = Math.max(0, Number(m.amount || 0));
      const pre = Math.max(0, Number(m.prePayment || 0));

      const effectivePaid = Math.min(req, amt + pre);
      m.remaining = Math.max(0, req - effectivePaid);

      if (req <= 0) m.status = "pending";
      else if (effectivePaid === 0) m.status = "pending";
      else if (m.remaining === 0) m.status = "paid";
      else m.status = "partial";
    };

    // ---------- ENSURE PAYMENT OBJECTS ----------
    d.firstPayment = d.firstPayment || {};
    d.secondPayment = d.secondPayment || {};
    d.finalPayment = d.finalPayment || {};

    const ensureDefaults = (m) => {
      m.status = m.status || "pending";
      m.amount = Number(m.amount || 0);
      m.requestedAmount = Number(m.requestedAmount || 0);
      m.remaining = Number(m.remaining || 0);
      m.method = m.method || "None";
      m.prePayment = Number(m.prePayment || 0);
    };

    ensureDefaults(d.firstPayment);
    ensureDefaults(d.secondPayment);
    ensureDefaults(d.finalPayment);

    // ---------- Total ----------
    const totalBookingAmt = Number(
      d.finalTotal || existingPaid + prevAmountYetToPay || 0,
    );
    if (!(totalBookingAmt > 0)) {
      return res.status(400).json({
        success: false,
        message: "Final total not set. Finalize quote first.",
      });
    }

    const firstReq = Number(d.firstPayment.requestedAmount || 0);
    const secondReq = isDeepCleaning
      ? 0
      : Number(d.secondPayment.requestedAmount || 0);
    const finalReq = Number(d.finalPayment.requestedAmount || 0);

    // ✅ Allocate existingPaid into milestone buckets
    // IMPORTANT: prePayment already exists inside paidAmount,
    // subtract it to avoid double-counting in amount buckets.
    const prePay = Math.max(0, Number(d.finalPayment?.prePayment || 0));
    let remainingPaid = Math.max(0, existingPaid - prePay);

    const firstPaidSoFar = Math.max(0, Math.min(firstReq, remainingPaid));
    remainingPaid -= firstPaidSoFar;

    let secondPaidSoFar = 0;
    if (!isDeepCleaning) {
      secondPaidSoFar = Math.max(0, Math.min(secondReq, remainingPaid));
      remainingPaid -= secondPaidSoFar;
    }

    const finalPaidSoFar = Math.max(0, Math.min(finalReq, remainingPaid));

    d.firstPayment.amount = firstPaidSoFar;
    if (!isDeepCleaning) d.secondPayment.amount = secondPaidSoFar;
    else d.secondPayment.amount = 0; // ✅ deep cleaning hard-lock
    d.finalPayment.amount = finalPaidSoFar;

    syncMilestone(d.firstPayment);
    syncMilestone(d.secondPayment);
    syncMilestone(d.finalPayment);

    // ---------- ADDITIONAL AMOUNT (round-off / extra) ----------
    const gateCompleted = isDeepCleaning
      ? firstReq > 0 &&
        d.firstPayment.status === "paid" &&
        isStageExactlyPaid(d.firstPayment)
      : secondReq > 0 &&
        d.secondPayment.status === "paid" &&
        isStageExactlyPaid(d.secondPayment);

    if (isAdditionalAmount === true && !gateCompleted) {
      return res.status(400).json({
        success: false,
        message: isDeepCleaning
          ? "Extra amount can be added only after First installment is fully paid."
          : "Extra amount can be added only after Second installment is fully paid.",
        stage,
        firstPayment: d.firstPayment,
        secondPayment: d.secondPayment,
        finalPayment: d.finalPayment,
      });
    }

    if (isAdditionalAmount === true && gateCompleted) {
      const extra = currentPaid;

      d.finalPayment.prePayment =
        Number(d.finalPayment.prePayment || 0) + extra;

      if (!d.finalPayment.method || d.finalPayment.method === "None") {
        d.finalPayment.method = String(paymentMethod);
      }

      syncMilestone(d.finalPayment);

      const remainingBookingAmount = updateBookingLevel();
      logPayment(
        isDeepCleaning
          ? "deep_cleaning_additional_amount_prePayment"
          : "additional_amount_prePayment",
      );
      if (d.paymentLink?.isActive) d.paymentLink.isActive = false;
      await booking.save();

      return res.status(200).json({
        success: true,
        message:
          "Additional amount stored in finalPayment.prePayment (requestedAmount preserved).",
        paidAmount: d.paidAmount,
        amountYetToPay: d.amountYetToPay,
        stage,
        firstPayment: d.firstPayment,
        secondPayment: d.secondPayment,
        finalPayment: d.finalPayment,
        extraStoredAsPrePayment: extra,
        remainingBookingAmount,
      });
    }

    // ---------- NORMAL PAYMENT APPLY ----------
    const prevFinalStatus = d.finalPayment.status;
    let overflowAppliedToFinal = 0;

    if (stage === "final") {
      // Pay FINAL directly
      const finalPaidNow = Number(d.finalPayment.amount || 0);
      const pendingFinal = Math.max(
        0,
        finalReq - (finalPaidNow + Number(d.finalPayment.prePayment || 0)),
      );

      const appliedToFinal = Math.min(currentPaid, pendingFinal);
      overflowAppliedToFinal = appliedToFinal;

      if (appliedToFinal > 0) {
        d.finalPayment.amount = finalPaidNow + appliedToFinal;

        if (!d.finalPayment.method || d.finalPayment.method === "None") {
          d.finalPayment.method = String(paymentMethod);
        }
        syncMilestone(d.finalPayment);
      }
    } else if (isDeepCleaning) {
      // ✅ Deep cleaning: pay FIRST (NOT second)
      const firstPaidNow = Number(d.firstPayment.amount || 0);
      const pendingFirst = Math.max(0, firstReq - firstPaidNow);

      const appliedToFirst = Math.min(currentPaid, pendingFirst);

      if (appliedToFirst > 0) {
        d.firstPayment.amount = firstPaidNow + appliedToFirst;

        if (!d.firstPayment.method || d.firstPayment.method === "None") {
          d.firstPayment.method = String(paymentMethod);
        }
        syncMilestone(d.firstPayment);
      }

      overflowAppliedToFinal = 0;
    } else {
      // House painting: pay SECOND
      const secondPaidNow = Number(d.secondPayment.amount || 0);
      const pendingSecond = Math.max(0, secondReq - secondPaidNow);

      const appliedToSecond = Math.min(currentPaid, pendingSecond);

      if (appliedToSecond > 0) {
        d.secondPayment.amount = secondPaidNow + appliedToSecond;

        if (!d.secondPayment.method || d.secondPayment.method === "None") {
          d.secondPayment.method = String(paymentMethod);
        }
        syncMilestone(d.secondPayment);
      }

      overflowAppliedToFinal = 0;
    }

    // if second installment is fully paid by cash/manual, deactivate payment link
    if (d.paymentLink?.isActive) {
      const linkStage = String(
        d.paymentLink.installmentStage || "",
      ).toLowerCase();

      if (linkStage === "second" && isStageExactlyPaid(d.secondPayment)) {
        d.paymentLink.isActive = false;
      }
    }

    const remainingBookingAmount = updateBookingLevel();

    // ✅ Stage auto - move
    if (d.paymentLink?.installmentStage) {
      if (isDeepCleaning) {
        if (d.firstPayment.remaining === 0 && firstReq > 0) {
          d.paymentLink.installmentStage = "final";
        }
      } else {
        if (d.secondPayment.remaining === 0 && secondReq > 0) {
          d.paymentLink.installmentStage = "final";
        }
      }
    }

    // if (d.paymentLink?.isActive) {
    //   const linkStage = String(d.paymentLink.installmentStage || "").toLowerCase();
    //   if (!linkStage || linkStage === stage) {
    //     d.paymentLink.isActive = false;
    //   }
    // }

    // ✅ COMPLETE ONLY WHEN FINAL is exactly paid (amount + prePayment)
    const finalIsExactlyPaid =
      stage === "final" && isStageExactlyPaid(d.finalPayment);
    const finalJustPaidNow = prevFinalStatus !== "paid" && finalIsExactlyPaid;

    if (finalJustPaidNow) {
      const customerId = booking.customer?.customerId;
      const vendorId = booking.assignedProfessional?.professionalId;
      const vendorName = booking.assignedProfessional?.name;
      const vendorPhoto = booking.assignedProfessional?.profile;

      d.paymentStatus = "Paid";
      booking.vendorRatingUrl = `${vendorRatingURL}?vendorId=${vendorId}&bookingId=${bookingId}&customerId=${customerId}&vendorName=${vendorName}&vendorPhoto=${vendorPhoto}`;

      if (
        [
          "Waiting for final payment",
          "Project Ongoing",
          "Job Ongoing",
        ].includes(String(d.status))
      ) {
        d.status = "Project Completed";
        const now = new Date();

        if (booking.assignedProfessional) {
          booking.assignedProfessional.completedDate = now;
          booking.assignedProfessional.completedTime = moment().format("LT");
        }
        d.jobEndedAt = now;
      }
    }

    logPayment();
    disablePaymentLinkIfFullyPaid();

    // idempotent finalize (keeps Paid + Project Completed consistent, settles prePayment too)
    finalizeIfFullyPaid({
      booking,
      bookingId,
      finalTotal: Number(
        d.finalTotal || existingPaid + prevAmountYetToPay || 0,
      ),
    });

    await booking.save();

    // #8 — when the admin records a CASH payment, confirm it to the customer
    // over WhatsApp (service-aware). Best-effort; never blocks the save.
    // NOTE: confirm these template names/params match the APPROVED Finbite ones.
    try {
      const c = booking?.customer || {};
      if (c.phone && String(d.paymentMethod).toLowerCase() === "cash") {
        const cashTpl =
          String(serviceType).toLowerCase() === "deep_cleaning"
            ? "dc_cash_payment_confirmation"
            : "hp_cash_payment_confirmation";
        await sendWhatsAppTemplate(c.phone, cashTpl, {
          bodyParams: [c.name || "there", String(Number(currentPaid) || 0)],
        });
      }
    } catch (e) {
      console.error(
        "[updateManualPayment] WA cash confirmation failed:",
        e?.message,
      );
    }

    try {
      const assigned = isAssignedToVendor(booking);

      if (assigned) {
        const isDeepCleaning =
          String(serviceType).toLowerCase() === "deep_cleaning";

        const shouldSkipForDeepCleaning =
          isDeepCleaning && String(stage) === "first";

        if (!shouldSkipForDeepCleaning) {
          await storeVendorPaymentNotification({
            vendorId: booking.assignedProfessional?.professionalId, // ✅ your booking vendorId
            booking,
            stage,
            amount: currentPaid, // was an undefined `amount` var → threw, so no
            // cash notification/push ever fired; currentPaid is this txn's amount
            method: d.paymentMethod,
            providerRef: providerRef,
          });
        }
      }
    } catch (e) {
      console.log("payment notification block error:", e);
    }

    return res.status(200).json({
      success: true,
      message: "Payment updated successfully",
      paidAmount: d.paidAmount,
      amountYetToPay: d.amountYetToPay,
      stage,
      firstPayment: d.firstPayment,
      secondPayment: d.secondPayment,
      finalPayment: d.finalPayment,
      overflowAppliedToFinal,
      remainingBookingAmount,
      finalJustPaidNow,
    });
  } catch (error) {
    console.log("updateManualPayment error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

exports.adminToCustomerPayment = async (req, res) => {
  try {
    const { bookingId, paymentMethod, paidAmount, providerRef } = req.body;

    if (!bookingId || !paymentMethod || paidAmount == null) {
      return res.status(400).json({
        success: false,
        message: "bookingId, paymentMethod, and paidAmount are required",
      });
    }

    const validPaymentMethods = ["Cash", "Card", "UPI", "Wallet"];
    if (!validPaymentMethods.includes(paymentMethod)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payment method" });
    }

    const amount = Number(paidAmount);

    if (amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Paid amount must be greater than zero",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking)
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });

    const d = booking.bookingDetails || (booking.bookingDetails = {});
    const serviceType = (booking.serviceType || "").toLowerCase();

    // ======================================================
    // 🟢 1. UPDATE FIRST PAYMENT
    // ======================================================
    if (!d.firstPayment) d.firstPayment = {};

    if (serviceType === "house_painting") {
      d.firstPayment = {}; // For house painting, no installments, clear first payment.
    } else {
      d.firstPayment.status = "paid";
      d.firstPayment.amount = amount;
      d.firstPayment.paidAt = new Date();
      d.firstPayment.method = paymentMethod;
    }

    // ======================================================
    // 🟢 2. UPDATE TOTALS
    // ======================================================
    d.paidAmount = (d.paidAmount || 0) + amount;

    // ======================================================
    // 🟢 3. DISABLE PAYMENT LINKS
    // ======================================================
    if (d.paymentLink?.isActive) d.paymentLink.isActive = false;

    // ======================================================
    // 🟢 4. IF ENQUIRY → CONVERT TO LEAD
    // ======================================================
    if (booking.isEnquiry) {
      booking.isEnquiry = false;
      // #11 — once converted, drop its "New Enquiry" admin notification so it
      // can't reopen the stale enquiry page.
      try {
        await notificationSchema.deleteMany({
          bookingId: String(booking._id),
          notificationType: "NEW_ENQUIRY_CREATED",
        });
      } catch (e) {
        console.error("[adminToCustomerPayment] enquiry notif cleanup:", e?.message);
      }
    }

    // ======================================================
    // 🟢 5. PUSH PAYMENT ENTRY INTO payments[] HISTORY
    // ======================================================
    if (!booking.payments) booking.payments = [];

    const paymentEntry = {
      at: new Date(),
      method: paymentMethod,
      amount,
      providerRef: generateProviderRef() || undefined,
    };

    // 🟢 House Painting → purpose only
    if (serviceType === "house_painting") {
      paymentEntry.purpose = "site_visit"; // For house painting, add 'site_visit' purpose.
    }

    // 🟢 Deep Cleaning (or others) → installment only
    if (serviceType === "deep_cleaning") {
      const stage = normalizeStage(
        d.paymentLink?.installmentStage,
        serviceType,
        d,
      );
      paymentEntry.installment = stage || undefined; // For deep cleaning, add the installment stage.
    }

    booking.payments.push(paymentEntry);

    await booking.save();

    return res.json({
      success: true,
      message: "Payment recorded successfully",
      bookingId: booking._id,
      paidAmount: d.paidAmount,
      amountYetToPay: d.amountYetToPay,
    });
  } catch (err) {
    console.error("making Payment error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error while processing payment",
      error: err.message,
    });
  }
};

// Update address and reset selected slots
exports.updateAddressAndResetSlots = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { address } = req.body;

    if (!address) {
      return res.status(400).json({
        success: false,
        message: "Address data is required",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    // Update address and reset selected slots
    booking.address = {
      houseFlatNumber:
        address.houseFlatNumber || booking.address.houseFlatNumber,
      streetArea: address.streetArea || booking.address.streetArea,
      landMark: address.landMark || booking.address.landMark,
      city: address.city || booking.address.city,
      location: address.location || booking.address.location,
    };

    // Reset selected slots as requested
    booking.selectedSlot = {
      slotTime: "",
      slotDate: "",
    };

    await booking.save();

    res.json({
      success: true,
      message: "Address updated and slots reset successfully",
      booking: booking,
    });
  } catch (error) {
    console.error("Error updating address and slots:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// Update selected slot only
exports.updateSelectedSlot = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { selectedSlot } = req.body;

    if (!selectedSlot) {
      return res.status(400).json({
        success: false,
        message: "Selected slot data is required",
      });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    // Update selected slot
    booking.selectedSlot = {
      slotTime: selectedSlot.slotTime || "",
      slotDate: selectedSlot.slotDate || "",
    };

    await booking.save();

    res.json({
      success: true,
      message: "Selected slot updated successfully",
      booking: booking,
    });
  } catch (error) {
    console.error("Error updating selected slot:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// sonali updates....
// new 08-01 requestedAmount + remaning
// exports.updateUserBooking = async (req, res) => {
//   try {
//     const { bookingId } = req.params;
//     const {
//       customer,
//       service,
//       bookingDetails,
//       address,
//       selectedSlot,
//       formName,
//     } = req.body;

//     const booking = await UserBooking.findById(bookingId);
//     if (!booking) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Booking not found" });
//     }

//     const serviceType = booking.serviceType;
//     const isDeepCleaning = serviceType === "deep_cleaning";
//     const isHousePainting = serviceType === "house_painting";

//     // ---------------- helpers ----------------
//     const n = (v) => {
//       const x = Number(v);
//       return Number.isFinite(x) ? x : 0;
//     };

//     const normStatus = (s) =>
//       String(s || "")
//         .toLowerCase()
//         .trim();

//     const calcRemaining = (reqAmt, paidAmt) =>
//       Math.max(0, n(reqAmt) - n(paidAmt));

//     /**
//      * ✅ Your final rule:
//      * pending  -> requestedAmount=new, amount=new, remaining=0
//      * partial  -> requestedAmount=new, amount untouched, remaining=requested-amount
//      * paid     -> don't touch
//      * status   -> NEVER change
//      */
//     const applyInstallmentUpdate = (inst, requestedAmountNew) => {
//       if (!inst) return;

//       const st = normStatus(inst.status);
//       const req = n(requestedAmountNew);

//       // Never touch paid installment
//       if (st === "paid") return;

//       if (st === "pending") {
//         inst.requestedAmount = req;
//         inst.amount = req;
//         inst.remaining = 0;
//         return;
//       }

//       if (st === "partial") {
//         inst.requestedAmount = req;
//         inst.amount = n(inst.amount); // keep as-is, just ensure numeric
//         inst.remaining = calcRemaining(inst.requestedAmount, inst.amount);
//         return;
//       }

//       // fallback safe behavior (if some unknown status appears)
//       inst.requestedAmount = req;
//       inst.amount = n(inst.amount);
//       inst.remaining = calcRemaining(inst.requestedAmount, inst.amount);
//     };

//     // ---------------- UPDATE CUSTOMER ----------------
//     if (customer) {
//       booking.customer = booking.customer || {};
//       booking.customer.name = customer.name ?? booking.customer.name;
//       booking.customer.phone = customer.phone ?? booking.customer.phone;
//       booking.customer.customerId =
//         customer.customerId ?? booking.customer.customerId;
//     }

//     // ---------------- UPDATE ADDRESS ----------------
//     if (address) {
//       booking.address = booking.address || {};
//       booking.address.houseFlatNumber =
//         address.houseFlatNumber ?? booking.address.houseFlatNumber;
//       booking.address.streetArea =
//         address.streetArea ?? booking.address.streetArea;
//       booking.address.landMark = address.landMark ?? booking.address.landMark;
//       booking.address.city = address.city ?? booking.address.city;
//       booking.address.location = address.location ?? booking.address.location;
//     }

//     // ---------------- UPDATE SLOT ----------------
//     if (selectedSlot) {
//       booking.selectedSlot = booking.selectedSlot || {};
//       booking.selectedSlot.slotDate =
//         selectedSlot.slotDate ?? booking.selectedSlot.slotDate;
//       booking.selectedSlot.slotTime =
//         selectedSlot.slotTime ?? booking.selectedSlot.slotTime;
//     }

//     // ---------------- UPDATE SERVICES (Deep Cleaning ONLY) ----------------
//     if (isDeepCleaning && Array.isArray(service)) {
//       booking.service = service.map((s) => ({
//         category: s.category,
//         subCategory: s.subCategory,
//         serviceName: s.serviceName,
//         price: n(s.price),
//         quantity: s.quantity || 1,
//         teamMembersRequired: s.teamMembersRequired || 0,
//         duration: s.duration || 0,
//         packageId: s.packageId,
//       }));
//     }

//     // ---------------- PAYMENT/TOTAL UPDATE (NO PAYMENT) ----------------
//     if (bookingDetails) {
//       booking.bookingDetails = booking.bookingDetails || {};
//       booking.bookingDetails.firstPayment =
//         booking.bookingDetails.firstPayment || {};
//       booking.bookingDetails.secondPayment =
//         booking.bookingDetails.secondPayment || {};
//       booking.bookingDetails.finalPayment =
//         booking.bookingDetails.finalPayment || {};

//       const incomingFinalTotal =
//         bookingDetails.finalTotal !== undefined
//           ? n(bookingDetails.finalTotal)
//           : n(booking.bookingDetails.finalTotal);

//       const incomingBookingAmount = n(bookingDetails.bookingAmount);
//       const incomingPaidAmount = n(bookingDetails.paidAmount);
//       const incomingRefundAmount = n(bookingDetails.refundAmount);

//       const prevFinalTotal = n(booking.bookingDetails.finalTotal);

//       // update totals (only what you are passing)
//       if (bookingDetails.finalTotal !== undefined) {
//         booking.bookingDetails.finalTotal = incomingFinalTotal;
//       }
//       if (bookingDetails.refundAmount !== undefined) {
//         booking.bookingDetails.refundAmount = incomingRefundAmount;
//       }
//       if (bookingDetails.bookingAmount !== undefined) {
//         booking.bookingDetails.bookingAmount = incomingBookingAmount;
//       }
//       if (bookingDetails.paidAmount !== undefined) {
//         booking.bookingDetails.paidAmount = incomingPaidAmount;
//       }

//       // HP site visit charges
//       if (bookingDetails.siteVisitCharges !== undefined && isHousePainting) {
//         booking.bookingDetails.siteVisitCharges = n(
//           bookingDetails.siteVisitCharges
//         );
//       }

//       // price changes log
//       if (!booking.bookingDetails.priceChanges)
//         booking.bookingDetails.priceChanges = [];
//       if (bookingDetails.priceChange) {
//         booking.bookingDetails.priceChanges.push(bookingDetails.priceChange);
//       }

//       // booking-level AYTP (always finalTotal - paidAmount)
//       const paidAmountDB = n(booking.bookingDetails.paidAmount);
//       const finalTotalDB = n(booking.bookingDetails.finalTotal);

//       booking.bookingDetails.amountYetToPay = Math.max(
//         0,
//         finalTotalDB - paidAmountDB
//       );

//       // only recalc installment requestedAmount if finalTotal changed
//       const finalTotalChanged = finalTotalDB !== prevFinalTotal;

//       if (finalTotalChanged) {
//         const fp = booking.bookingDetails.firstPayment;
//         const sp = booking.bookingDetails.secondPayment;
//         const fip = booking.bookingDetails.finalPayment;

//         const fpStatus = normStatus(fp.status);
//         const spStatus = normStatus(sp.status);
//         const fipStatus = normStatus(fip.status);

//         // ---------- HOUSE PAINTING: 3 installments ----------
//         if (isHousePainting) {
//           // 1) First installment due (first not paid)
//           if (fpStatus !== "paid") {
//             const req = Math.round(finalTotalDB * 0.4);
//             applyInstallmentUpdate(fp, req);
//           }
//           // 2) Second installment due (first paid, second not paid)
//           else if (fpStatus === "paid" && spStatus !== "paid") {
//             const firstReqDB = n(fp.requestedAmount);
//             const req = Math.max(
//               0,
//               Math.round(finalTotalDB * 0.8) - firstReqDB
//             );
//             applyInstallmentUpdate(sp, req);
//           }
//           // 3) Final installment due (first+second paid, final not paid)
//           else if (
//             fpStatus === "paid" &&
//             spStatus === "paid" &&
//             fipStatus !== "paid"
//           ) {
//             const firstReqDB = n(fp.requestedAmount);
//             const secondReqDB = n(sp.requestedAmount);
//             const req = Math.max(0, finalTotalDB - (firstReqDB + secondReqDB));
//             applyInstallmentUpdate(fip, req);
//           }
//         }

//         // ---------- DEEP CLEANING: 2 installments ----------
//         if (isDeepCleaning) {
//           const fp = booking.bookingDetails.firstPayment;
//           const fip = booking.bookingDetails.finalPayment;

//           const fpStatus = normStatus(fp.status);
//           const fipStatus = normStatus(fip.status);

//           // 1) First installment due
//           if (fpStatus !== "paid") {
//             const req = Math.round(finalTotalDB * 0.2);
//             applyInstallmentUpdate(fp, req);
//           }
//           // 2) Final installment due (first paid)
//           else if (fpStatus === "paid" && fipStatus !== "paid") {
//             const firstReqDB = n(fp.requestedAmount);
//             const req = Math.max(0, finalTotalDB - firstReqDB);
//             applyInstallmentUpdate(fip, req);
//           }
//         }
//       }

//       // ✅ IMPORTANT: Do not touch statuses. Do not modify other installments.
//       // ✅ Only the due installment gets updated when finalTotal changes.
//     }

//     if (formName) booking.formName = formName;

//     await booking.save();

//     return res.json({
//       success: true,
//       message: "Booking updated successfully",
//       booking,
//     });
//   } catch (err) {
//     console.error("UPDATE BOOKING ERROR:", err);
//     return res
//       .status(500)
//       .json({ success: false, message: "Internal server error" });
//   }
// };

exports.updateUserBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const {
      customer,
      service,
      bookingDetails,
      address,
      selectedSlot,
      formName,
    } = req.body;

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const serviceType = booking.serviceType;
    const isDeepCleaning = serviceType === "deep_cleaning";
    const isHousePainting = serviceType === "house_painting";

    // ---------------- helpers ----------------
    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : 0;
    };

    const normStatus = (s) =>
      String(s || "")
        .toLowerCase()
        .trim();

    /**
     * ✅ Updated as per your requirement:
     *
     * - NEVER touch if status = "paid"
     * - NEVER change status anywhere
     *
     * - If status = "pending" AND requestedAmount (DB) is 0  -> DON'T TOUCH (vendor will request later)
     * - If status = "pending" AND requestedAmount (DB) > 0  -> update:
     *      requestedAmount = newReq
     *      amount = 0
     *      remaining = newReq   (or newReq - prePayment for final stage)
     *
     * - If status = "partial" AND requestedAmount (DB) > 0 -> update:
     *      requestedAmount = newReq
     *      remaining = newReq - amount  (and if final stage: newReq - prePayment - amount)
     *
     * - Safety fallback: if unknown status, behave like partial-style calc
     */
    const applyInstallmentUpdate = (
      inst,
      newRequestedAmount,
      { isFinalStage = false } = {},
    ) => {
      if (!inst) return;

      const st = normStatus(inst.status);
      const newReq = Math.max(0, n(newRequestedAmount));

      // never touch paid
      if (st === "paid") return;

      const existingReq = n(inst.requestedAmount);

      // ✅ if pending and not requested yet (req=0), do not update anything
      if (st === "pending" && existingReq === 0) return;

      // prePayment only matters in final stage as per your rule
      const prePayment = isFinalStage ? n(inst.prePayment) : 0;
      const paidAmount = n(inst.amount);

      if (st === "pending") {
        // requested already exists (>0) -> update it
        inst.requestedAmount = newReq;
        inst.amount = 0; // ✅ as you said
        inst.remaining = Math.max(0, newReq - prePayment); // ✅ final stage considers prepayment
        return;
      }

      if (st === "partial") {
        // if somehow partial but requestedAmount=0, skip (safe)
        if (existingReq === 0) return;

        inst.requestedAmount = newReq;
        // keep amount as-is (already partially paid)
        inst.amount = paidAmount;
        inst.remaining = Math.max(0, newReq - prePayment - paidAmount);
        return;
      }

      // fallback safe behavior (unknown status)
      if (existingReq === 0) return; // still respect "vendor will request later"
      inst.requestedAmount = newReq;
      inst.amount = paidAmount;
      inst.remaining = Math.max(0, newReq - prePayment - paidAmount);
    };

    // ---------------- UPDATE CUSTOMER ----------------
    if (customer) {
      booking.customer = booking.customer || {};
      booking.customer.name = customer.name ?? booking.customer.name;
      booking.customer.phone = customer.phone ?? booking.customer.phone;
      booking.customer.customerId =
        customer.customerId ?? booking.customer.customerId;
    }

    // ---------------- UPDATE ADDRESS ----------------
    if (address) {
      booking.address = booking.address || {};
      booking.address.houseFlatNumber =
        address.houseFlatNumber ?? booking.address.houseFlatNumber;
      booking.address.streetArea =
        address.streetArea ?? booking.address.streetArea;
      booking.address.landMark = address.landMark ?? booking.address.landMark;
      booking.address.city = address.city ?? booking.address.city;
      booking.address.location = address.location ?? booking.address.location;
    }

    // ---------------- UPDATE SLOT ----------------
    if (selectedSlot) {
      booking.selectedSlot = booking.selectedSlot || {};

      const prevSlotDate = booking.selectedSlot.slotDate || "";
      const prevSlotTime = booking.selectedSlot.slotTime || "";

      const newSlotDate = selectedSlot.slotDate ?? booking.selectedSlot.slotDate;
      const newSlotTime = selectedSlot.slotTime ?? booking.selectedSlot.slotTime;

      // Preserve the FIRST slot the customer booked when the slot is changed
      // here via Edit — mirrors the reschedule endpoint so admin can always
      // see the original booking date & time below the current one. Only
      // stamp originalSlot once (so the very first slot survives repeated
      // edits) and only when the slot is actually changing.
      const slotChanging =
        String(newSlotDate || "") !== String(prevSlotDate) ||
        String(newSlotTime || "") !== String(prevSlotTime);
      const hasOriginal =
        booking.originalSlot?.slotDate || booking.originalSlot?.slotTime;
      if (slotChanging && !hasOriginal && (prevSlotDate || prevSlotTime)) {
        booking.originalSlot = {
          slotDate: prevSlotDate,
          slotTime: prevSlotTime,
        };
      }

      booking.selectedSlot.slotDate = newSlotDate;
      booking.selectedSlot.slotTime = newSlotTime;
    }

    // ---------------- UPDATE SERVICES (Deep Cleaning ONLY) ----------------
    if (isDeepCleaning && Array.isArray(service)) {
      booking.service = service.map((s) => ({
        category: s.category,
        subCategory: s.subCategory,
        serviceName: s.serviceName,
        price: n(s.price),
        quantity: s.quantity || 1,
        teamMembersRequired: s.teamMembersRequired || 0,
        duration: s.duration || 0,
        packageId: s.packageId,
        coinDeduction: Number(s.coinDeduction) || 0,
      }));
    }

    // ---------------- PAYMENT/TOTAL UPDATE (NO PAYMENT) ----------------
    if (bookingDetails) {
      booking.bookingDetails = booking.bookingDetails || {};
      booking.bookingDetails.firstPayment =
        booking.bookingDetails.firstPayment || {};
      booking.bookingDetails.secondPayment =
        booking.bookingDetails.secondPayment || {};
      booking.bookingDetails.finalPayment =
        booking.bookingDetails.finalPayment || {};

      const incomingFinalTotal =
        bookingDetails.finalTotal !== undefined
          ? n(bookingDetails.finalTotal)
          : n(booking.bookingDetails.finalTotal);

      const incomingBookingAmount = n(bookingDetails.bookingAmount);
      const incomingPaidAmount = n(bookingDetails.paidAmount);
      const incomingRefundAmount = n(bookingDetails.refundAmount);

      const prevFinalTotal = n(booking.bookingDetails.finalTotal);

      // update totals (only what you are passing)
      if (bookingDetails.finalTotal !== undefined) {
        booking.bookingDetails.finalTotal = incomingFinalTotal;
      }
      if (bookingDetails.refundAmount !== undefined) {
        const prevRefund = n(booking.bookingDetails.refundAmount);
        booking.bookingDetails.refundAmount = incomingRefundAmount;
        if (incomingRefundAmount > prevRefund) {
          booking.bookingDetails.refundedAt = new Date();
          pushRefundEntry(
            booking.bookingDetails,
            incomingRefundAmount - prevRefund,
            "edit",
            prevRefund,
            booking.createdDate,
          );
        }
      }
      if (bookingDetails.bookingAmount !== undefined) {
        booking.bookingDetails.bookingAmount = incomingBookingAmount;
      }
      if (bookingDetails.paidAmount !== undefined) {
        booking.bookingDetails.paidAmount = incomingPaidAmount;
      }

      // HP site visit charges
      if (bookingDetails.siteVisitCharges !== undefined && isHousePainting) {
        booking.bookingDetails.siteVisitCharges = n(
          bookingDetails.siteVisitCharges,
        );
      }

      // price changes log
      if (!booking.bookingDetails.priceChanges)
        booking.bookingDetails.priceChanges = [];
      if (bookingDetails.priceChange) {
        booking.bookingDetails.priceChanges.push(bookingDetails.priceChange);
      }

      // booking-level AYTP (always finalTotal - paidAmount)
      const paidAmountDB = n(booking.bookingDetails.paidAmount);
      const finalTotalDB = n(booking.bookingDetails.finalTotal);

      booking.bookingDetails.amountYetToPay = Math.max(
        0,
        finalTotalDB - paidAmountDB,
      );

      // only recalc installment requestedAmount if finalTotal changed
      const finalTotalChanged = finalTotalDB !== prevFinalTotal;

      if (finalTotalChanged) {
        const fp = booking.bookingDetails.firstPayment;
        const sp = booking.bookingDetails.secondPayment;
        const fip = booking.bookingDetails.finalPayment;

        const fpStatus = normStatus(fp.status);
        const spStatus = normStatus(sp.status);
        const fipStatus = normStatus(fip.status);

        // ---------- HOUSE PAINTING: 3 installments ----------
        if (isHousePainting) {
          // 1) First installment due (first not paid)
          if (fpStatus !== "paid") {
            const req = Math.round(finalTotalDB * 0.4);
            applyInstallmentUpdate(fp, req, { isFinalStage: false });
          }
          // 2) Second installment due (first paid, second not paid)
          else if (fpStatus === "paid" && spStatus !== "paid") {
            const firstReqDB = n(fp.requestedAmount);
            const req = Math.max(
              0,
              Math.round(finalTotalDB * 0.8) - firstReqDB,
            );
            applyInstallmentUpdate(sp, req, { isFinalStage: false });
          }
          // 3) Final installment due (first+second paid, final not paid)
          else if (
            fpStatus === "paid" &&
            spStatus === "paid" &&
            fipStatus !== "paid"
          ) {
            const firstReqDB = n(fp.requestedAmount);
            const secondReqDB = n(sp.requestedAmount);
            const req = Math.max(0, finalTotalDB - (firstReqDB + secondReqDB));
            applyInstallmentUpdate(fip, req, { isFinalStage: true }); // ✅ prepayment handled here
          }
        }

        // ---------- DEEP CLEANING: 2 installments ----------
        if (isDeepCleaning) {
          const fp2 = booking.bookingDetails.firstPayment;
          const fip2 = booking.bookingDetails.finalPayment;

          const fp2Status = normStatus(fp2.status);
          const fip2Status = normStatus(fip2.status);

          // 1) First installment due
          if (fp2Status !== "paid") {
            const req = Math.round(finalTotalDB * 0.2);
            applyInstallmentUpdate(fp2, req, { isFinalStage: false });
          }
          // 2) Final installment due (first paid)
          else if (fp2Status === "paid" && fip2Status !== "paid") {
            const firstReqDB = n(fp2.requestedAmount);
            const req = Math.max(0, finalTotalDB - firstReqDB);
            applyInstallmentUpdate(fip2, req, { isFinalStage: true }); // ✅ prepayment handled here
          }
        }
      }

      // ✅ IMPORTANT: Do not touch statuses. Do not modify other installments.
      // ✅ Only the due installment gets updated when finalTotal changes.
      // ✅ And even then: pending + requestedAmount=0 stays untouched (vendor will request later).
    }

    if (formName) booking.formName = formName;

    await booking.save();

    return res.json({
      success: true,
      message: "Booking updated successfully",
      booking,
    });
  } catch (err) {
    console.error("UPDATE BOOKING ERROR:", err);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};

// new 08-01 requestedAmount
exports.updateEnquiry = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const data = req.body;

    if (!bookingId) {
      return res.status(400).json({ message: "bookingId is required" });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!booking.isEnquiry) {
      return res.status(400).json({ message: "Booking is not an enquiry" });
    }

    const { customer, address, selectedSlot, formName, service, finalize } =
      data;

    //---------------------------------------------
    // DETECT SERVICE TYPE
    //---------------------------------------------
    const serviceType =
      booking.serviceType ||
      detectServiceType(formName, service || booking.service);

    // If the finalize call is going to create a Razorpay order, we MUST
    // keep isEnquiry:true until makePayment verifies the signature. The
    // client may send isEnquiry:false in the payload (it doesn't yet know
    // payment hasn't gone through) — overriding that here prevents the
    // doc from being stuck "not an enquiry" after a failed/cancelled pay,
    // which used to make subsequent "Proceed to Pay" clicks fail with 400.
    const incomingSiteVisit = Number(
      data?.bookingDetails?.siteVisitCharges ??
        booking.bookingDetails?.siteVisitCharges ??
        0,
    );
    const willPayOnline =
      !!finalize &&
      (serviceType === "deep_cleaning" ||
        (serviceType === "house_painting" && incomingSiteVisit > 0));

    // Enrich customer (name/phone may have been collected at OTP time only)
    if (customer) {
      booking.customer = booking.customer || {};
      booking.customer.customerId =
        customer.customerId ?? booking.customer.customerId;
      booking.customer.name = customer.name ?? booking.customer.name;
      booking.customer.phone = customer.phone ?? booking.customer.phone;
    }

    //========================================================
    // 📌 HOUSE PAINTING — address + slot + siteVisitCharges
    //========================================================
    if (serviceType === "house_painting") {
      if (address) {
        booking.address = booking.address || {};
        booking.address.houseFlatNumber =
          address.houseFlatNumber ?? booking.address.houseFlatNumber;
        booking.address.streetArea =
          address.streetArea ?? booking.address.streetArea;
        booking.address.landMark = address.landMark ?? booking.address.landMark;
        booking.address.city = address.city ?? booking.address.city;
        booking.address.location = address.location ?? booking.address.location;
      }

      if (selectedSlot) {
        booking.selectedSlot = booking.selectedSlot || {};
        booking.selectedSlot.slotDate =
          selectedSlot.slotDate ?? booking.selectedSlot.slotDate;
        booking.selectedSlot.slotTime =
          selectedSlot.slotTime ?? booking.selectedSlot.slotTime;
      }

      if (formName) booking.formName = formName;

      const { bookingDetails = {} } = data;
      booking.bookingDetails = booking.bookingDetails || {};

      if (
        bookingDetails.siteVisitCharges !== undefined &&
        bookingDetails.siteVisitCharges !== null
      ) {
        booking.bookingDetails.siteVisitCharges = Number(
          bookingDetails.siteVisitCharges || 0,
        );
      }

      // On finalize from checkout: house painting sends a single "House Painters & Waterproofing" line
      if (finalize && Array.isArray(service) && service.length) {
        booking.service = service.map((s) => ({
          category: s.category || "House Painting",
          subCategory: s.subCategory || "",
          serviceName: s.serviceName || "",
          price: Number(s.price || 0),
          quantity: Number(s.quantity || 1),
          teamMembersRequired: Number(s.teamMembersRequired) || 0,
          duration: Number(s.duration) || 0,
          packageId: s.packageId,
          coinDeduction: Number(s.coinsForVendor ?? s.coinDeduction) || 0,
        }));
      }

      // Allow caller to flip isEnquiry (used by the site-visit-free confirm
      // flow). When an online payment is pending, force-keep it true so a
      // failed/cancelled pay doesn't leave the doc stuck non-enquiry.
      if (typeof data.isEnquiry === "boolean") {
        booking.isEnquiry = willPayOnline ? true : data.isEnquiry;
      }
    }
    //========================================================
    // 📌 DEEP CLEANING — full update (service + amounts)
    //========================================================
    else {
      const { bookingDetails = {}, isEnquiry } = data;

      booking.bookingDetails = booking.bookingDetails || {};
      booking.bookingDetails.firstPayment =
        booking.bookingDetails.firstPayment || {};
      booking.bookingDetails.finalPayment =
        booking.bookingDetails.finalPayment || {};

      if (service?.length) {
        booking.service = service.map((s) => ({
          category: s.category || "",
          subCategory: s.subCategory || "",
          serviceName: s.serviceName || "",
          price: Number(s.price || 0),
          quantity: Number(s.quantity || 0),
          teamMembersRequired: Number(s.teamMembersRequired || 0),
          duration: s.duration || 0,
          packageId: s.packageId,
          coinDeduction: Number(s.coinDeduction ?? s.coinsForVendor) || 0,
        }));
      }

      // Compute the cart total from whichever service array we have (the
      // newly-incoming one takes precedence; otherwise use what's already
      // on the booking). Mirrors createBooking's logic so finalize works
      // even when the client hasn't pre-computed bookingAmount/finalTotal.
      const sourceServices =
        Array.isArray(service) && service.length
          ? service
          : booking.service || [];
      const computedTotal = sourceServices.reduce(
        (sum, s) => sum + Number(s?.price || 0) * (Number(s?.quantity) || 1),
        0,
      );

      // Prefer explicit values from the client; fall back to computed.
      const explicitFinalTotal = Number(bookingDetails.finalTotal || 0);
      const finalTotal =
        explicitFinalTotal > 0 ? explicitFinalTotal : computedTotal;

      const explicitBookingAmount = Number(bookingDetails.bookingAmount || 0);
      // Deep cleaning collects 20% online as the first installment.
      const bookingAmount =
        explicitBookingAmount > 0
          ? explicitBookingAmount
          : Math.round(finalTotal * 0.2);

      const paidAmount = Number(bookingDetails.paidAmount || 0);
      const amountYetToPay = Math.max(0, finalTotal - bookingAmount);

      booking.bookingDetails.originalTotalAmount = finalTotal;
      booking.bookingDetails.finalTotal = finalTotal;
      booking.bookingDetails.bookingAmount = bookingAmount;
      booking.bookingDetails.paidAmount = paidAmount;
      booking.bookingDetails.amountYetToPay = amountYetToPay;

      booking.bookingDetails.firstPayment.requestedAmount = bookingAmount;
      booking.bookingDetails.firstPayment.amount = 0;
      booking.bookingDetails.firstPayment.remaining = bookingAmount;
      booking.bookingDetails.firstPayment.method = "None";
      booking.bookingDetails.firstPayment.status = "pending";
      booking.bookingDetails.firstPayment.paidAt = null;

      booking.bookingDetails.finalPayment.amount = 0;
      booking.bookingDetails.finalPayment.status = "pending";
      booking.bookingDetails.finalPayment.paidAt = null;
      booking.bookingDetails.finalPayment.requestedAmount = 0;
      booking.bookingDetails.finalPayment.remaining = 0;
      booking.bookingDetails.finalPayment.method = "None";

      if (!booking.bookingDetails.priceChanges) {
        booking.bookingDetails.priceChanges = [];
      }
      if (bookingDetails.priceChange) {
        booking.bookingDetails.priceChanges.push(bookingDetails.priceChange);
      }

      if (address) {
        booking.address = { ...booking.address, ...address };
      }
      if (selectedSlot) {
        booking.selectedSlot = { ...booking.selectedSlot, ...selectedSlot };
      }

      // Force-keep isEnquiry:true when an online payment is pending.
      if (typeof isEnquiry === "boolean") {
        booking.isEnquiry = willPayOnline ? true : isEnquiry;
      }
      if (formName) booking.formName = formName;
    }

    await booking.save();

    //========================================================
    // 📌 FINALIZE — create Razorpay order (mirrors createBooking)
    //     Payment-verify (makePayment) flips isEnquiry:false on success.
    //========================================================
    let razorpayOrder = null;

    if (finalize) {
      let purpose = null;
      if (serviceType === "deep_cleaning") {
        purpose = "dc_first";
      } else if (serviceType === "house_painting") {
        const sv = Number(booking.bookingDetails?.siteVisitCharges || 0);
        if (sv > 0) purpose = "site_visit";
      }

      if (purpose) {
        try {
          razorpayOrder = await createRazorpayOrderForBooking({
            bookingId: booking._id,
            purpose,
          });

          const pay_type = "auto-pay";
          const paymentLinkUrl = `${redirectionUrl}${booking._id}/${Date.now()}/${pay_type}`;

          await UserBooking.findByIdAndUpdate(
            booking._id,
            {
              $set: {
                "bookingDetails.paymentLink": {
                  url: paymentLinkUrl,
                  isActive: true,
                  providerRef: generateProviderRef(),
                  installmentStage:
                    purpose === "dc_first" ? "first" : "site_visit",
                  razorpayOrderId: razorpayOrder?.orderId,
                  amount: razorpayOrder?.amount,
                  currency: razorpayOrder?.currency || "INR",
                  purpose,
                },
              },
            },
            { new: true },
          );
        } catch (e) {
          console.error("updateEnquiry: Razorpay order creation failed", e);
          return res.status(500).json({
            success: false,
            message: "Failed to create payment order",
            error: e.message,
          });
        }
      }
    }

    const updatedBooking = await UserBooking.findById(booking._id).lean();

    // #11 — once an enquiry becomes a real lead, convert its earlier
    // "New Enquiry" admin notification into a "New Lead" one. Otherwise the
    // admin's only notification for the now-lead was NEW_ENQUIRY_CREATED, which
    // opened /enquiry-details (the wrong page). Paid paths flip isEnquiry later
    // in payment.service, which does the same conversion.
    if (updatedBooking?.isEnquiry === false) {
      try {
        // #11 — the enquiry became a lead: REMOVE its "New Enquiry" admin
        // notification (leads don't notify admin, and a stale enquiry
        // notification would wrongly route to /enquiry-details).
        await notificationSchema.deleteMany({
          bookingId: booking._id,
          notificationType: "NEW_ENQUIRY_CREATED",
        });
      } catch (e) {
        console.error(
          "[updateEnquiry] enquiry->lead notif cleanup failed:",
          e?.message,
        );
      }
    }

    // #4 booking confirmation. This is the MAIN website path: the enquiry
    // (created at OTP-verify) is finalized here. When there's no online
    // payment pending — e.g. a free House Painting site visit — the booking
    // becomes a real lead right now, so send the confirmation. Paid paths
    // (Deep Cleaning / paid site visit) stay isEnquiry:true and send it from
    // payment.service.verify after the payment succeeds. Best-effort.
    if (finalize && !willPayOnline && updatedBooking?.isEnquiry === false) {
      try {
        await sendBookingConfirmation(updatedBooking);
      } catch (e) {
        console.error("[updateEnquiry] WA confirmation failed:", e?.message);
      }

      // #9a — this finalize path (e.g. a free House Painting site-visit lead)
      // flips isEnquiry:false here but previously NEVER fanned the lead out to
      // vendors, so no vendor was invited/pushed. Mirror createBooking: await
      // the fan-out (so Render doesn't kill it after the response) and bust the
      // slot cache. Paid paths (DC / paid site visit) stay isEnquiry:true and
      // fan out from payment.service after payment — they are unaffected.
      try {
        await fanOutLeadToEligibleVendors(updatedBooking);
      } catch (err) {
        console.error("[updateEnquiry] fanout failed:", err?.message);
      }
      const sDate = updatedBooking?.selectedSlot?.slotDate;
      if (sDate) {
        invalidateForDate(sDate).catch((err) =>
          console.error("[updateEnquiry] cache invalidate failed:", err?.message),
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: finalize
        ? "Enquiry finalized — complete payment to confirm"
        : "Enquiry updated successfully",
      bookingId: booking._id,
      serviceType,
      booking: updatedBooking,
      razorpayOrder,
    });
  } catch (error) {
    console.error("Error updating enquiry:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

// exports.updateEnquiry = async (req, res) => {
//   try {
//     const { bookingId } = req.params;
//     const data = req.body;

//     if (!bookingId) {
//       return res.status(400).json({ message: "bookingId is required" });
//     }

//     const booking = await UserBooking.findById(bookingId);
//     if (!booking) {
//       return res.status(404).json({ message: "Booking not found" });
//     }

//     if (!booking.isEnquiry) {
//       return res.status(400).json({ message: "Booking is not an enquiry" });
//     }

//     const { address, selectedSlot, formName, service } = data;

//     //---------------------------------------------
//     // DETECT SERVICE TYPE
//     //---------------------------------------------
//     const serviceType =
//       booking.serviceType ||
//       detectServiceType(formName, service || booking.service);

//     //========================================================
//     // 📌 RULE: HOUSE PAINTING — ONLY UPDATE ADDRESS + SLOT
//     //========================================================
//     if (serviceType === "house_painting") {
//       console.log("Updating ONLY address & slot for house painting enquiry");

//       // Update Address
//       if (address) {
//         booking.address.houseFlatNumber =
//           address.houseFlatNumber ?? booking.address.houseFlatNumber;

//         booking.address.streetArea =
//           address.streetArea ?? booking.address.streetArea;

//         booking.address.landMark = address.landMark ?? booking.address.landMark;

//         booking.address.city = address.city ?? booking.address.city;

//         booking.address.location = address.location ?? booking.address.location;
//       }

//       // Update Slot
//       if (selectedSlot) {
//         booking.selectedSlot.slotDate =
//           selectedSlot.slotDate ?? booking.selectedSlot.slotDate;

//         booking.selectedSlot.slotTime =
//           selectedSlot.slotTime ?? booking.selectedSlot.slotTime;
//       }

//       if (formName) booking.formName = formName;

//       await booking.save();

//       return res.status(200).json({
//         success: true,
//         message: "House painting enquiry updated (address & slot only)",
//         booking,
//       });
//     }

//     //========================================================
//     // 📌 DEEP CLEANING — FULL UPDATE LOGIC
//     //========================================================

//     const { bookingDetails = {}, isEnquiry } = data;

//     // Ensure nested structures
//     booking.bookingDetails = booking.bookingDetails || {};
//     booking.bookingDetails.firstPayment =
//       booking.bookingDetails.firstPayment || {};
//     booking.bookingDetails.finalPayment =
//       booking.bookingDetails.finalPayment || {};

//     //----------------------------
//     // SERVICE UPDATE
//     //----------------------------
//     if (service?.length) {
//       booking.service = service.map((s) => ({
//         category: s.category || "",
//         subCategory: s.subCategory || "",
//         serviceName: s.serviceName || "",
//         price: Number(s.price || 0),
//         quantity: Number(s.quantity || 0),
//         teamMembersRequired: Number(s.teamMembersRequired || 0),
//         duration: s.duration || 0,
//         packageId: s.packageId,
//       }));
//     }

//     //----------------------------
//     // BACKEND CONTROLLED AMOUNT LOGIC
//     //----------------------------
//     const bookingAmount = Number(bookingDetails.bookingAmount || 0);
//     const finalTotal = Number(bookingDetails.finalTotal || 0);
//     const paidAmount = Number(bookingDetails.paidAmount || 0);

//     const amountYetToPay = Math.max(0, finalTotal - bookingAmount);

//     booking.bookingDetails.finalTotal = finalTotal;
//     booking.bookingDetails.bookingAmount = bookingAmount;
//     booking.bookingDetails.paidAmount = paidAmount;
//     booking.bookingDetails.amountYetToPay = amountYetToPay;

//     //----------------------------
//     // PAYMENT MILESTONE LOGIC
//     //----------------------------
//     // FIRST PAYMENT
//     booking.bookingDetails.firstPayment.amount = bookingAmount;
//     booking.bookingDetails.firstPayment.status = "pending";
//     booking.bookingDetails.firstPayment.paidAt = null;

//     // FINAL PAYMENT (always reset)
//     booking.bookingDetails.finalPayment.amount = 0;
//     booking.bookingDetails.finalPayment.status = "pending";
//     booking.bookingDetails.finalPayment.paidAt = null;

//     /* ==================================
//          🔥 PRICE CHANGES UPDATE
//          ================================== */
//     // Initialize priceChanges array if it doesn't exist
//     if (!booking.bookingDetails.priceChanges) {
//       booking.bookingDetails.priceChanges = [];
//     }

//     // Append new price change if provided (from frontend)
//     if (bookingDetails.priceChange) {
//       booking.bookingDetails.priceChanges.push(bookingDetails.priceChange);
//     }

//     //----------------------------
//     // ADDRESS UPDATE
//     //----------------------------
//     if (address) {
//       booking.address = {
//         ...booking.address,
//         ...address,
//       };
//     }

//     //----------------------------
//     // SLOT UPDATE
//     //----------------------------
//     if (selectedSlot) {
//       booking.selectedSlot = {
//         ...booking.selectedSlot,
//         ...selectedSlot,
//       };
//     }

//     if (typeof isEnquiry === "boolean") booking.isEnquiry = isEnquiry;
//     if (formName) booking.formName = formName;

//     await booking.save();

//     return res.status(200).json({
//       success: true,
//       message: "Enquiry updated successfully",
//       booking,
//     });
//   } catch (error) {
//     console.error("Error updating enquiry:", error);
//     return res.status(500).json({
//       success: false,
//       message: "Server error",
//       error: error.message,
//     });
//   }
// };

exports.updateBookingField = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { field, value } = req.body;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        message: "bookingId is required",
      });
    }

    // ✅ Allowed fields
    const allowedFields = ["isRead", "isDismmised", "isEnquiry"];
    if (!field || !allowedFields.includes(field)) {
      return res.status(400).json({
        success: false,
        message: `field must be one of: ${allowedFields.join(", ")}`,
      });
    }

    // ✅ All must be boolean
    if (typeof value !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "value must be boolean",
      });
    }

    const updateObj = { [field]: value };

    // ✅ If dismissing, always mark read too
    if (field === "isDismmised" && value === true) {
      updateObj.isRead = true;
    }

    // ✅ If un-dismissing, do nothing extra (keep isRead as is)

    const updatedBooking = await UserBooking.findByIdAndUpdate(
      bookingId,
      { $set: updateObj },
      { new: true, runValidators: true },
    );

    if (!updatedBooking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    // #11 — once an enquiry is converted to a lead (isEnquiry -> false) or
    // dismissed, REMOVE its "New Enquiry" admin notification. Otherwise the
    // notification lingers and clicking it reopens /enquiry-details with
    // now-stale/incorrect data. This is the "Convert as Lead" button path.
    if (
      (field === "isEnquiry" && value === false) ||
      (field === "isDismmised" && value === true)
    ) {
      try {
        await notificationSchema.deleteMany({
          bookingId: String(bookingId),
          notificationType: "NEW_ENQUIRY_CREATED",
        });
      } catch (e) {
        console.error(
          "[updateBookingField] enquiry notif cleanup failed:",
          e?.message,
        );
      }
    }

    // When an enquiry becomes a lead, give it the admin-configured vendor-coin
    // value so a vendor who responds is charged correctly. A raw enquiry carries
    // a placeholder service with coinDeduction=0, so the respond-time recompute
    // (computeBookingCoinPolicy) would otherwise fall back to 0. Resolve the
    // amount (HP -> PricingConfig.vendorCoins for the booking's city) and stamp
    // it onto the service, so the lead durably carries it like a normal lead.
    if (field === "isEnquiry" && value === false) {
      try {
        const policy = await computeBookingCoinPolicy(updatedBooking);
        const coins = Number(policy?.requiredCoins || 0);
        if (
          coins > 0 &&
          Array.isArray(updatedBooking.service) &&
          updatedBooking.service.length
        ) {
          // Put the full amount on the first service and zero the rest, so the
          // per-service sum equals the resolved coin value.
          updatedBooking.service.forEach((s, i) => {
            s.coinDeduction = i === 0 ? coins : 0;
          });
          await updatedBooking.save({ validateBeforeSave: false });
        } else if (coins <= 0) {
          console.warn(
            "[updateBookingField] convert-to-lead: could not resolve vendor coins",
            "(city may be empty or has no PricingConfig.vendorCoins) for booking",
            String(bookingId),
          );
        }
      } catch (e) {
        console.error(
          "[updateBookingField] coin stamp on convert failed:",
          e?.message,
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: `Updated ${field}`,
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Error in updateBookingField:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.setLeadReminder = async (req, res) => {
  try {
    const { leadId, vendorId, reminderAt } = req.body;

    if (!leadId || !reminderAt) {
      return res.status(400).json({
        success: false,
        message: "leadId and reminderAt required",
      });
    }

    const dt = new Date(reminderAt);
    if (Number.isNaN(dt.getTime())) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid reminderAt" });
    }

    // ✅ find latest booking for this lead (if vendorId passed, filter it)

    const booking = await UserBooking.findOne({
      _id: leadId,
    }).sort({ createdAt: -1 });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found for this lead",
      });
    }

    // ✅ set reminder inside booking
    booking.leadReminder = {
      reminderAt: dt,
      status: "pending",
      sentAt: null,
    };

    await booking.save();

    const newNotification = {
      vendorId: String(vendorId),
      notificationType: "REMINDER",
      thumbnailTitle: "Lead Reminder",
      message: "You have a reminder for a lead",
      status: "unread",
      metaData: { bookingId: String(leadId) },
    };

    try {
      const created = await vendorNotification.create(newNotification);
      console.log("✅ vendorNotification saved:", created._id);
    } catch (e) {
      console.log("❌ vendorNotification create failed:", e?.message);
      if (e?.errors) console.log("validation errors:", Object.keys(e.errors));
    }

    return res.json({
      success: true,
      message: "Reminder set successfully",
      data: booking.leadReminder,
      bookingId: booking._id, // helpful for debug
    });
  } catch (e) {
    console.log("setLeadReminder error:", e);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

exports.changeVendor = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { bookingId, oldVendorId, newVendorId, changedBy, reason } = req.body;

    if (!bookingId)
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    if (!oldVendorId)
      return res
        .status(400)
        .json({ success: false, message: "oldVendorId is required" });
    if (!newVendorId)
      return res
        .status(400)
        .json({ success: false, message: "newVendorId is required" });

    if (String(oldVendorId) === String(newVendorId)) {
      return res.status(400).json({
        success: false,
        message: "oldVendorId and newVendorId cannot be same",
      });
    }

    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : 0;
    };

    const pad2 = (x) => String(x).padStart(2, "0");
    const nowStr = () => {
      const d = new Date();
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    };

    let updatedBooking = null;

    await session.withTransaction(async () => {
      // 1) Load booking
      const booking = await UserBooking.findById(bookingId).session(session);
      if (!booking) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      // 2) Required coins via shared policy.
      // HP+siteVisit=0 → shouldDeduct=false (no deduction, no refund);
      // HP+siteVisit>0 → uses PricingConfig.vendorCoins (unified with eligibility);
      // DC → sums service[].coinDeduction.
      const policy = await computeBookingCoinPolicy(booking);
      const requiredCoins = policy.requiredCoins;
      const shouldDeductCoins = policy.shouldChargeCoins;

      if (shouldDeductCoins && requiredCoins <= 0) {
        const err = new Error(
          "Coin deduction not configured for this booking.",
        );
        err.statusCode = 400;
        throw err;
      }

      // 3) Old vendor invite entry
      const oldInvite = (booking.invitedVendors || []).find(
        (iv) => String(iv.professionalId) === String(oldVendorId),
      );

      const oldHadDeduction = !!oldInvite?.coinsDeducted;
      const refundCoins = oldHadDeduction
        ? n(oldInvite?.coinsDeductedValue)
        : 0;

      // 4) Ensure new vendor invite exists
      await UserBooking.updateOne(
        {
          _id: bookingId,
          "invitedVendors.professionalId": { $ne: String(newVendorId) },
        },
        {
          $addToSet: {
            invitedVendors: {
              professionalId: String(newVendorId),
              invitedAt: new Date(),
              responseStatus: "pending",
              coinsDeducted: false,
              coinsDeductedValue: 0,
              coinsRefunded: false,
              coinsRefundedValue: 0,
            },
          },
        },
        { session },
      );

      // Re-fetch for latest invites
      const booking2 = await UserBooking.findById(bookingId).session(session);
      if (!booking2) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      const newInvite = (booking2.invitedVendors || []).find(
        (iv) => String(iv.professionalId) === String(newVendorId),
      );
      const newAlreadyDeducted = !!newInvite?.coinsDeducted;

      // 5) Deduct from NEW vendor (only if policy says deduct + not already deducted).
      // Skipped for HP+siteVisit=0 — symmetric with respondConfirmJobVendorLine.
      if (shouldDeductCoins && !newAlreadyDeducted) {
        const deductRes = await vendorAuthSchema.updateOne(
          { _id: newVendorId, "wallet.coins": { $gte: requiredCoins } },
          { $inc: { "wallet.coins": -requiredCoins } },
          { session },
        );

        if (deductRes.matchedCount === 0) {
          const vendorNow = await vendorAuthSchema
            .findById(newVendorId)
            .session(session);
          const available = n(vendorNow?.wallet?.coins);

          const err = new Error(
            `New vendor has insufficient wallet coins. Required ${requiredCoins}, available ${available}.`,
          );
          err.statusCode = 400;
          throw err;
        }

        const newVendorAfter = await vendorAuthSchema
          .findById(newVendorId)
          .session(session);
        const newCoins = n(newVendorAfter?.wallet?.coins);

        await vendorAuthSchema.updateOne(
          { _id: newVendorId },
          { $set: { "wallet.canRespondLead": newCoins > 0 } },
          { session },
        );

        // new vendor respond (assigned) so deduct
        await walletTransaction.create(
          [
            {
              vendorId: String(newVendorId),
              title: "Lead Responded",
              coin: requiredCoins,
              transactionType: "lead response",
              amount: 0,
              gst18Perc: 0,
              totalPaid: 0,
              type: "deduct",
              date: new Date(),
              metaData: {
                bookingId,
                bookingCode: booking2?.bookingDetails?.booking_id,
                serviceType: booking2?.serviceType,
                oldVendorId: String(oldVendorId),
                newVendorId: String(newVendorId),
                reason: reason || "Change vendor so coin deducted",
                changedBy: changedBy || "admin",
              },
            },
          ],
          { session },
        );
      }

      // 6) Refund OLD vendor (only if deducted before and not already refunded)
      // optional safety: prevent double refund
      const oldAlreadyRefunded = !!oldInvite?.coinsRefunded;

      if (refundCoins > 0 && !oldAlreadyRefunded) {
        await vendorAuthSchema.updateOne(
          { _id: oldVendorId },
          { $inc: { "wallet.coins": refundCoins } },
          { session },
        );

        const oldVendorAfter = await vendorAuthSchema
          .findById(oldVendorId)
          .session(session);
        const oldCoins = n(oldVendorAfter?.wallet?.coins);

        await vendorAuthSchema.updateOne(
          { _id: oldVendorId },
          { $set: { "wallet.canRespondLead": oldCoins > 0 } },
          { session },
        );
        // refund to old vendor so add
        await walletTransaction.create(
          [
            {
              vendorId: String(oldVendorId),
              title: "Vendor change (refund)",
              coin: refundCoins,
              transactionType: "change vendor refund",
              amount: 0,
              gst18Perc: 0,
              totalPaid: 0,
              type: "added",
              date: new Date(),
              metaData: {
                bookingId,
                bookingCode: booking2?.bookingDetails?.booking_id,
                serviceType: booking2?.serviceType,
                oldVendorId: String(oldVendorId),
                newVendorId: String(newVendorId),
                reason: reason || "vendor changed so coin refunded",
                changedBy: changedBy || "admin",
              },
            },
          ],
          { session },
        );
      }

      // 7) Build assignedProfessional OBJECT (✅ matches schema)
      const newVendorDoc = await vendorAuthSchema
        .findById(newVendorId)
        .select("_id vendor.vendorName vendor.mobileNumber vendor.profileImage")
        .session(session);

      console.log("vendorAuthSchema", newVendorDoc);

      if (!newVendorDoc) {
        const err = new Error("New vendor not found");
        err.statusCode = 404;
        throw err;
      }

      const assignedProfessionalObj = {
        professionalId: String(newVendorDoc._id),
        name: newVendorDoc.vendor.vendorName || "-",
        phone: newVendorDoc.vendor.mobileNumber || "-",
        profile: newVendorDoc.vendor.profileImage || "",
        acceptedDate: new Date(),
        acceptedTime: nowStr(),
        // keep other fields empty; schema allows them
      };

      // 8) Update booking + invited vendor entries
      const now = new Date();

      const setOps = {
        assignedProfessional: assignedProfessionalObj,

        // old vendor status must be one of enum values
        "invitedVendors.$[old].responseStatus": "declined",
        "invitedVendors.$[old].cancelledAt": now,
        "invitedVendors.$[old].cancelledBy": "external",

        // mark refund flags on old invite if refunded
        ...(refundCoins > 0 && !oldAlreadyRefunded
          ? {
              "invitedVendors.$[old].coinsRefunded": true,
              "invitedVendors.$[old].coinsRefundedAt": now,
              "invitedVendors.$[old].coinsRefundedValue": refundCoins,
            }
          : {}),

        // new vendor invite status (must be enum) - "accepted" works
        "invitedVendors.$[new].responseStatus": "accepted",
        "invitedVendors.$[new].respondedAt": now,
      };

      if (shouldDeductCoins && !newAlreadyDeducted) {
        setOps["invitedVendors.$[new].coinsDeducted"] = true;
        setOps["invitedVendors.$[new].coinsDeductedAt"] = now;
        setOps["invitedVendors.$[new].coinsDeductedValue"] = requiredCoins;
      }

      updatedBooking = await UserBooking.findOneAndUpdate(
        { _id: bookingId },
        { $set: setOps },
        {
          new: true,
          runValidators: true,
          session,
          arrayFilters: [
            { "old.professionalId": String(oldVendorId) }, // ✅ correct key
            { "new.professionalId": String(newVendorId) }, // ✅ correct key
          ],
        },
      );

      if (!updatedBooking) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }
    });

    return res.status(200).json({
      success: true,
      message: "Vendor changed successfully",
      booking: updatedBooking,
    });
  } catch (error) {
    console.error("Error in changing Vendor:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error?.message || "Server error",
    });
  } finally {
    session.endSession();
  }
};

// > { issues while updating remaining amt after successful partial payment [cash/UPI]
// makePayment API not updating remaining amt to the second installment.amt.
// status jneed to change paid, update payments array, remainig should 0, update method based on current paymentMethod[UPI,Cash]}
// > {releasing final payment fron vendor app, the remaining gets overriding - need to preserve }
// > need to keep single controller . either makePayment or updateManualPayment

// ============================================================================
// New Lead — Notified Vendors APIs
// ----------------------------------------------------------------------------
// Business rule: when a new lead is created, the system notifies all eligible
// vendors in that area (entry per vendor is recorded in invitedVendors[]).
// Admin can view that list, and additionally notify ANY vendor of the same
// city — regardless of availability/coins/team/area — until one vendor
// responds (responseStatus = "accepted"), at which point the lead transitions
// to ongoing and the assigned vendor takes over.
// ============================================================================

// Booking statuses where the lead is no longer in "new lead" mode and we
// should not allow further admin notifications.
const NEW_LEAD_BLOCKED_STATUSES = new Set([
  "confirmed",
  "job ongoing",
  "survey ongoing",
  "survey completed",
  "job completed",
  "hired",
  "project ongoing",
  "project completed",
  "waiting for final payment",
  "cancelled",
  "admin cancelled",
  "customer cancelled",
  "cancelled rescheduled",
]);

exports.getNotifiedVendorsForBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid bookingId" });
    }

    const booking = await UserBooking.findById(bookingId)
      .select("invitedVendors")
      .lean();

    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    // #17: a vendor whose slot is already full for this lead is marked
    // "slot_full" — drop them so they no longer show in the admin's
    // "Vendors Notified" list (they can never accept this lead).
    const invited = (
      Array.isArray(booking.invitedVendors) ? booking.invitedVendors : []
    ).filter((iv) => String(iv?.responseStatus || "") !== "slot_full");

    const ids = invited
      .map((iv) => iv?.professionalId)
      .filter(Boolean)
      .map((id) => String(id))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (!ids.length) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }

    const vendors = await vendorAuthSchema
      .find({ _id: { $in: ids } })
      .select("vendor activeStatus isArchived wallet")
      .lean();

    const byId = new Map(vendors.map((v) => [String(v._id), v]));

    // Preserve invite order (most recent first via invitedAt desc)
    const data = invited
      .slice()
      .sort((a, b) => {
        const ta = a?.invitedAt ? new Date(a.invitedAt).getTime() : 0;
        const tb = b?.invitedAt ? new Date(b.invitedAt).getTime() : 0;
        return tb - ta;
      })
      .map((iv) => {
        const v = byId.get(String(iv?.professionalId || ""));
        return {
          vendorId: String(iv?.professionalId || ""),
          name: v?.vendor?.vendorName || "Unknown Vendor",
          profileImage: v?.vendor?.profileImage || "",
          city: v?.vendor?.city || "",
          serviceType: v?.vendor?.serviceType || "",
          mobileNumber: v?.vendor?.mobileNumber || null,
          isArchived: !!v?.isArchived,
          invitedAt: iv?.invitedAt || null,
          respondedAt: iv?.respondedAt || null,
          responseStatus: iv?.responseStatus || "pending",
        };
      });

    return res.status(200).json({ success: true, count: data.length, data });
  } catch (err) {
    console.error("getNotifiedVendorsForBooking error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// Returns the nearest *eligible* vendors for a booking — the pool the
// auto-fanout WOULD notify if it ran right now. Same pipeline as the
// slot picker (radius + coins + KPI + team). Used by the admin lead
// detail page to display nearby vendors even when the booking is still
// an unpaid enquiry and fanout hasn't fired yet.
//
// Returns lightweight profile cards (id, name, profileImage, city,
// serviceType). No PII beyond what the admin already sees elsewhere.
exports.getNearbyEligibleVendorsForBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid bookingId" });
    }

    const booking = await UserBooking.findById(bookingId).lean();
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const serviceType = booking.serviceType;
    const lat = booking?.address?.location?.coordinates?.[1];
    const lng = booking?.address?.location?.coordinates?.[0];
    const city = booking?.address?.city;

    if (!serviceType || lat == null || lng == null) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }

    const vendorQuery = {
      "vendor.serviceType":
        serviceType === "deep_cleaning" ? /clean/i : /paint/i,
    };
    if (city) {
      const cityRegex = buildCityMatchRegex(city);
      if (cityRegex) vendorQuery["vendor.city"] = cityRegex;
    }
    const vendors = await vendorAuthSchema.find(vendorQuery).lean();
    if (!vendors.length) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }

    const { requiredCoins } = await computeBookingCoinPolicy(booking);
    const minTeamMembers =
      serviceType === "deep_cleaning"
        ? (booking.service || []).reduce(
            (m, s) => Math.max(m, Number(s?.teamMembersRequired || 0)),
            1,
          )
        : 1;

    const { eligibleVendors } = await filterEligibleVendors({
      vendors,
      lat,
      lng,
      requiredCoins,
      serviceType,
      minTeamMembers,
      bookingPincode: extractPincode(booking?.address?.streetArea),
      includeDebug: false,
    });

    const data = eligibleVendors.map((v) => ({
      vendorId: String(v._id),
      name: v?.vendor?.vendorName || "Unknown Vendor",
      profileImage: v?.vendor?.profileImage || "",
      city: v?.vendor?.city || "",
      serviceType: v?.vendor?.serviceType || "",
      mobileNumber: v?.vendor?.mobileNumber || null,
    }));

    return res.status(200).json({ success: true, count: data.length, data });
  } catch (err) {
    console.error("getNearbyEligibleVendorsForBooking error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// Re-runs the auto-fanout for an existing booking. Used when admins
// notice a vendor who SHOULD have been notified (e.g. their pincode
// matches the lead) is missing from invitedVendors — usually because
// the vendor was onboarded AFTER the lead was created, so the original
// fanout couldn't have known about them. Idempotent: vendors already in
// invitedVendors are skipped, no duplicates pushed.
//
// We bypass the isEnquiry guard inside fanOutLeadToEligibleVendors here
// (by stamping isEnquiry: false on a shallow clone) so the admin lead
// detail page can show "Vendor Received" timestamps for enquiries too.
// The clone is only for the fanout call — the persisted booking stays
// untouched, so payment-state semantics elsewhere don't shift.
exports.refanoutLead = async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid bookingId" });
    }

    const booking = await UserBooking.findById(bookingId).lean();
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    // Force-fanout view of the booking — the underlying fanout function
    // short-circuits unless isEnquiry === false. The DB row is unchanged.
    const fanoutInput = { ...booking, isEnquiry: false };
    const result = await fanOutLeadToEligibleVendors(fanoutInput);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("refanoutLead error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// Aggregate Amount Yet to be Paid across all ongoing leads.
// "Ongoing" = booking payment done (firstPayment.status === "paid" OR
// paidAmount > 0) AND status is not Cancelled/Completed AND
// amountYetToPay > 0. Date-independent per spec: this represents real
// outstanding receivables right now, not a periodised metric.
exports.getAmountYetToPayAggregate = async (req, res) => {
  try {
    const vendorId = String(req.query.vendorId || "").trim();

    // Spec: for every lead where Booking Payment is done AND final
    // payment is yet to be done, sum (Total GSV − Amount Paid).
    // Date-independent — always all ongoing leads.
    //
    // "Booking Payment is done"   →  firstPayment.status === "paid"
    //                                OR paidAmount > 0 (advance taken)
    // "final payment is yet to be done" → finalTotal > paidAmount
    //                                    (comparing two fields needs
    //                                    $expr, not a regular match)
    //
    // We deliberately do NOT use the stored bookingDetails.amountYetToPay
    // here. That field is written by ~20 different code paths
    // (advance, second installment, refunds, lead reschedule, …) and
    // can drift from the true (finalTotal − paidAmount). Computing it
    // live keeps the dashboard total honest regardless of stored-field
    // drift.
    const match = {
      isEnquiry: false,
      $or: [
        { "bookingDetails.firstPayment.status": "paid" },
        { "bookingDetails.paidAmount": { $gt: 0 } },
      ],
      "bookingDetails.status": {
        $nin: [
          "Cancelled",
          "Customer Cancelled",
          "Admin Cancelled",
          "Project Completed",
          "Completed",
        ],
      },
      $expr: {
        $gt: [
          { $ifNull: ["$bookingDetails.finalTotal", 0] },
          { $ifNull: ["$bookingDetails.paidAmount", 0] },
        ],
      },
    };

    if (vendorId) {
      match["assignedProfessional.professionalId"] = vendorId;
    }

    const result = await UserBooking.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalGsv: {
            $sum: { $ifNull: ["$bookingDetails.finalTotal", 0] },
          },
          totalPaid: {
            $sum: { $ifNull: ["$bookingDetails.paidAmount", 0] },
          },
          ongoingLeads: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          totalGsv: 1,
          totalPaid: 1,
          ongoingLeads: 1,
          // Spec formula: Amount Yet to be Paid = Total GSV − Amount Paid
          amountYetToPay: { $subtract: ["$totalGsv", "$totalPaid"] },
        },
      },
    ]);

    const agg = result[0] || {
      totalGsv: 0,
      totalPaid: 0,
      amountYetToPay: 0,
      ongoingLeads: 0,
    };

    return res.status(200).json({
      success: true,
      // Floor at 0 — over-collection (paid > GSV due to a refund pending)
      // would otherwise show as a negative receivable, which is confusing.
      amountYetToPay: Math.max(0, Number(agg.amountYetToPay || 0)),
      totalGsv: Number(agg.totalGsv || 0),
      totalPaid: Number(agg.totalPaid || 0),
      ongoingLeads: Number(agg.ongoingLeads || 0),
    });
  } catch (err) {
    console.error("getAmountYetToPayAggregate error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Server error" });
  }
};

exports.notifyVendorForLead = async (req, res) => {
  try {
    const { bookingId, vendorId } = req.body || {};

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid bookingId" });
    }
    if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid vendorId" });
    }

    const booking = await UserBooking.findById(bookingId);
    if (!booking) {
      return res
        .status(404)
        .json({ success: false, message: "Booking not found" });
    }

    const status = String(booking?.bookingDetails?.status || "")
      .toLowerCase()
      .trim();

    const acceptedAlready = (booking.invitedVendors || []).some(
      (iv) =>
        String(iv?.responseStatus || "")
          .toLowerCase()
          .trim() === "accepted",
    );

    if (acceptedAlready || NEW_LEAD_BLOCKED_STATUSES.has(status)) {
      return res.status(409).json({
        success: false,
        message:
          "Lead has already been responded to or closed — cannot notify more vendors.",
      });
    }

    const vendor = await vendorAuthSchema.findById(vendorId).lean();
    if (!vendor) {
      return res
        .status(404)
        .json({ success: false, message: "Vendor not found" });
    }
    if (vendor.isArchived) {
      return res.status(400).json({
        success: false,
        message: "Cannot notify an archived vendor.",
      });
    }

    // Block notifying a vendor whose slot is already booked at this lead's
    // time — otherwise the vendor sees the lead, taps Accept, and gets a
    // 409 from respondConfirmJobVendorLine. Reject here with a clear
    // message PLUS a list of alternative vendors who ARE free at this
    // slot, so the admin panel can show them and the admin can pick one
    // without leaving the screen.
    const slotDate = booking?.selectedSlot?.slotDate;
    const slotTime = booking?.selectedSlot?.slotTime;
    if (slotDate && slotTime) {
      const durationMinutes = computeBookingDuration(booking);
      if (durationMinutes) {
        try {
          await validateVendorSlotAvailable({
            vendorId: String(vendorId),
            date: slotDate,
            slotTime,
            durationMinutes,
            serviceType: booking.serviceType,
            excludeBookingId: String(bookingId),
          });
        } catch (e) {
          const status = e.status || 409;
          // On slot conflict, surface free alternatives so the admin
          // doesn't have to bounce back to the lead screen.
          let alternativeVendors = [];
          if (status === 409) {
            try {
              alternativeVendors = await findFreeAlternativeVendors({
                booking,
                excludeVendorId: String(vendorId),
                slotDate,
                slotTime,
                durationMinutes,
              });
            } catch (altErr) {
              console.error(
                "notifyVendorForLead - alternative lookup failed:",
                altErr?.message,
              );
            }
          }
          return res.status(status).json({
            success: false,
            message:
              e.message ||
              "Vendor already has a booking at this slot — choose a different vendor or slot.",
            alternativeVendors,
          });
        }
      }
    }

    const alreadyInvited = (booking.invitedVendors || []).some(
      (iv) => String(iv?.professionalId) === String(vendorId),
    );

    if (!alreadyInvited) {
      // $addToSet uses identity equality on subdocs — guard with the
      // professionalId-not-equal filter so re-runs don't create duplicates
      // even if invitedAt timestamps differ.
      await UserBooking.updateOne(
        {
          _id: bookingId,
          "invitedVendors.professionalId": { $ne: String(vendorId) },
        },
        {
          $push: {
            invitedVendors: {
              professionalId: String(vendorId),
              invitedAt: new Date(),
              responseStatus: "pending",
            },
          },
        },
      );
    }

    // Persist an in-app notification record (vendor's Android app polls this).
    try {
      await vendorNotification.create({
        vendorId: String(vendorId),
        notificationType: "LEAD",
        thumbnailTitle: "New Lead Available",
        message:
          "A new lead has been shared with you. Open the app to view & respond.",
        status: "unread",
        metaData: {
          bookingId: String(bookingId),
          notifiedBy: "admin",
        },
      });
    } catch (e) {
      console.log(
        "notifyVendorForLead - vendorNotification create failed:",
        e?.message,
      );
    }

    return res.status(200).json({
      success: true,
      alreadyInvited,
      message: alreadyInvited
        ? "Vendor was already notified — re-notification sent."
        : "Vendor notified successfully.",
    });
  } catch (err) {
    console.error("notifyVendorForLead error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
