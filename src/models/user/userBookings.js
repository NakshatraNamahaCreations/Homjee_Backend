const mongoose = require("mongoose");

const customerSchema = new mongoose.Schema({
  customerId: String,
  name: String,
  phone: String,
});
const serviceSchema = new mongoose.Schema({
  // serviceId: String,
  category: String,
  subCategory: String,
  serviceName: String,
  price: Number,
  quantity: Number,
  teamMembersRequired: Number,
  packageId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "DeepCleaningPackage",
  },
  duration: Number,
  coinDeduction: Number,
});
const PriceChangeSchema = new mongoose.Schema(
  {
    adjustmentAmount: {
      type: Number,
      required: true,
      min: 1,
    },
    proposedTotal: {
      type: Number,
      required: true,
      min: 0,
    },
    reason: {
      type: String,
      // required: true, // enable it when production
      // trim: true,
    },
    scopeType: {
      type: String,
      trim: true, // e.g., "Add Room", "Upgrade Paint", etc.
    },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    requestedBy: {
      type: String,
      enum: ["admin", "vendor", "customer"],
      required: true,
    },
    requestedAt: {
      type: Date,
      default: Date.now,
    },

    // Approval
    approvedBy: {
      type: String,
      enum: ["admin", "customer"],
    },
    approvedAt: Date,

    // Rejection
    rejectedBy: {
      type: String,
      enum: ["admin", "customer"],
    },
    rejectedAt: Date,
  },
  { _id: false }
);

const PaymentMilestoneSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "partial", "paid", "failed", "No Payment"],
      default: "pending",
    },
    amount: {
      type: Number,
      default: 0,
    },
    paidAt: Date,
    method: {
      type: String,
      enum: ["None", "Cash", "Card", "UPI", "Wallet"],
      default: "None",
    },
    requestedAmount: { type: Number, default: 0 }, // preserver installment amt for each request
    remaining: {
      type: Number,
      default: 0
    },
    prePayment: {
      type: Number,
      default: 0,
    },
  },
  { _id: false }
);

const bookingDetailsSchema = new mongoose.Schema(
  {
    bookingDate: Date,
    bookingTime: String,
    booking_id: String,
    status: {
      type: String,
      enum: [
        "Pending",
        "Confirmed", //accepted or responded
        "Job Ongoing", // started - deep cleaning
        "Survey Ongoing", //started - house painting
        "Survey Completed", //ended - house painting
        "Job Completed", //ended - deep cleaning
        "Customer Cancelled", // from the vendor app
        "Admin Cancelled", // from the vendor app
        "Cancelled", // from the website by customer themself
        "Cancelled Rescheduled", // old booking canelled created new booking for reschedule by customer/admin
        "Customer Unreachable",
        "Rescheduled", // rescheduled by vendor from vendor app
        "Pending Hiring", // mark hiring
        "Hired", // first payment done
        "Project Ongoing", // project started house painting
        "Waiting for final payment",
        "Project Completed", // project completed
        "Negotiation",
        "Customer Denied",
        "Set Remainder",
      ],
      default: "Pending",
    },
    isJobStarted: { type: Boolean, default: false },

    // 🔁 Price Change Tracking
    priceChanges: {
      type: [PriceChangeSchema],
      default: [],
    },
    hasPriceUpdated: { type: Boolean, default: false },
    priceUpdateRequestedToUser: { type: Boolean, default: false },
    priceUpdateRequestedToAdmin: { type: Boolean, default: false },
    // 💰 Core Amounts (never change original)
    // Not required at enquiry creation — filled in during checkout / progressive update
    originalTotalAmount: {
      type: Number,
      default: 0,
    },
    finalTotal: {
      type: Number,
      default: 0,
    },

    // 💳 Installment Tracking (clear & explicit)
    firstPayment: {
      type: PaymentMilestoneSchema,
      default: () => ({}),
    },
    secondPayment: {
      type: PaymentMilestoneSchema,
      default: () => ({}),
    },
    finalPayment: {
      type: PaymentMilestoneSchema,
      default: () => ({}),
    },

    // 🧾 Legacy / Derived Fields (optional for compatibility)
    paidAmount: { type: Number, default: 0 }, // total paid so far
    amountYetToPay: { type: Number, default: 0 },
    bookingAmount: Number, // initial payment from website
    refundAmount: Number, // running total of all refunds
    // #1a/#1b — when the last refund was recorded. Was written by the cancel
    // handlers but missing from the schema, so Mongoose silently dropped it.
    refundedAt: Date,
    // #1a/#1b — one entry per refund, so the money dashboard can show each
    // refund as its own paid-list row on the day it was actually made.
    refunds: [
      {
        _id: false,
        amount: { type: Number, required: true },
        at: { type: Date, default: Date.now },
        source: { type: String }, // admin_refund | admin_cancel | cancel_approval | edit
      },
    ],
    cancelApprovedAt: Date,
    hasLeadLocked: Boolean,
    // 💳 Payment method (last used)
    paymentMethod: {
      type: String,
      enum: ["Cash", "Card", "UPI", "Wallet", "None"],
    },

    // 🔗 Payment Link
    paymentLink: {
      url: String,
      isActive: { type: Boolean, default: true },
      providerRef: String,
      installmentStage: { type: String },

      // ✅ add for Razorpay
      razorpayOrderId: String,
      amount: Number,
      currency: { type: String, default: "INR" },
      purpose: String,              // "dc_first" | "site_visit"
    },

    paymentStatus: {
      type: String,
      enum: [
        "Paid",
        "Unpaid",
        "Refunded",
        "Partial Payment", // second installment sending
        "Partially Completed", // second installment done, job ongoing
        "Waiting for final payment", // job end, waiting for final payment
      ],
      default: "Unpaid",
    },

    // 📅 Project Timing
    startProject: { type: Boolean, default: false },
    isSurveyStarted: { type: Boolean, default: false },
    projectStartDate: Date,
    startProjectRequestedAt: Date,
    startProjectApprovedAt: Date,
    jobEndRequestedAt: Date,
    jobEndedAt: Date,

    // 🔐 OTP for starting project
    startProjectOtp: String, // hashed
    startProjectOtpExpiry: Date,

    // 📝 Other
    siteVisitCharges: Number,
    otp: Number,
  },
  {
    _id: false, // if embedded in UserBooking
  }
);

const invitedVendorSchema = new mongoose.Schema({
  professionalId: String,
  invitedAt: Date,
  respondedAt: Date,
  cancelledAt: Date,
  cancelledBy: {
    type: String,
    enum: ["internal", "external"], // internal = vendor (app), external = customer/admin (website)
    // default: "external", // safer default
  },
  responseStatus: {
    type: String,
    enum: [
      "pending",
      "accepted",
      "declined",
      "started",
      "completed",
      "customer_cancelled",
      // "vendor_cancelled",
      "unreachable",
      "pending_hiring",
      "mark_hiring",
      // Set by first-accept-wins: another vendor accepted this lead first,
      // so this invite is closed without action from the vendor.
      "superseded",
    ],
    default: "pending",
  },
  coinsDeducted: { type: Boolean, default: false },
  coinsDeductedAt: { type: Date },
  coinsDeductedValue: { type: Number, default: 0 },

  coinsRefunded: { type: Boolean, default: false },
  coinsRefundedAt: { type: Date },
  coinsRefundedValue: { type: Number, default: 0 },
});

const selectedTeam = new mongoose.Schema(
  {
    memberId: String,
    memberName: String,
  },
  { _id: false }
);
const backupSchema = new mongoose.Schema(
  {
    bookingDetails: mongoose.Schema.Types.Mixed,
    selectedSlot: mongoose.Schema.Types.Mixed
  }, { _id: false }
);
const assignedProfessionalSchema = new mongoose.Schema({
  professionalId: String,
  name: String,
  phone: String,
  profile: String,
  acceptedDate: Date,
  acceptedTime: String,
  startedDate: Date,
  startedTime: String,
  endedDate: Date,
  endedTime: String,
  completedDate: Date,
  completedTime: String,
  hiring: {
    markedDate: Date,
    markedTime: String,
    hiredDate: Date,
    hiredTime: String,
    teamMember: [selectedTeam],
    projectDate: Array,
    noOfDay: Number,
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quote" },
    status: { type: String, enum: ["active", "cancelled"], default: "active" },
    cancelledAt: Date,
    cancelReason: String, // NEW ("auto-unpaid" | "admin-cancel" | "vendor-cancel")
    autoCancelAt: Date,
    backup: backupSchema

  },
});
const selectedSlot = new mongoose.Schema({
  slotTime: String,
  slotDate: String,
});

const leadReminderSchema = new mongoose.Schema(
  {
    reminderAt: { type: Date, required: true, index: true },
    status: {
      type: String,
      enum: ["pending", "sent", "cancelled"],
      default: "pending",
      index: true,
    },
    sentAt: { type: Date },
  },
  { timestamps: true, _id: false } // ✅ correct place
);

const userBookingSchema = new mongoose.Schema({
  customer: customerSchema,
  service: [serviceSchema],
  bookingDetails: bookingDetailsSchema,
  assignedProfessional: assignedProfessionalSchema,
  address: {
    houseFlatNumber: String,
    streetArea: String,
    landMark: String,
    city: String,
    location: {
      type: {
        type: String,
        enum: ["Point"],
        default: "Point",
      },
      coordinates: {
        type: [Number],
        default: [0, 0],
      },
    },
  },
  payments: [
    {
      at: { type: Date, default: Date.now },
      method: { type: String, enum: ["Cash", "Card", "UPI", "Wallet"] },
      amount: { type: Number, required: true },
      providerRef: String,
      installment: { type: String, enum: ["first", "second", "final"] }, // helpful for reporting
      purpose: String
    },
  ],
  serviceType: {
    type: String,
    enum: [
      "deep_cleaning",
      "house_painting",
      "packers_&_movers",
      "home_interior",
      // Home page "Get a call back" enquiry — name + phone only, no service
      // chosen. Category shows as "Not Specified" until admin follows up.
      "not_specified",
    ],
    required: true,
  },
  selectedSlot: selectedSlot,
  // First slot the customer booked. Preserved across reschedules so the
  // admin can see the original booking time on a rescheduled lead. Set
  // by the reschedule endpoint on the first reschedule; left alone on
  // subsequent reschedules (so the FIRST slot stays, not the immediately
  // previous one).
  originalSlot: selectedSlot,
  isEnquiry: Boolean,
  isRead: { type: Boolean, default: false }, //New Field
  isDismmised: { type: Boolean, default: false }, //New Field
  // Which automated WhatsApp follow-ups have already been sent for this
  // booking, so the cron never sends the same one twice. Keys are the
  // follow-up ids from whatsappFollowupCron (e.g. enquiryFollowup1).
  waFollowups: { type: Object, default: {} },
  // Pending points #10b — set when a returning customer's open enquiry is
  // reused, so the enquiry follow-ups restart from that moment instead of
  // the (old) createdDate. createdDate itself is never changed.
  enquiryRefreshedAt: Date,
  invitedVendors: [invitedVendorSchema],
  vendorRatingUrl: String,
  leadReminder: leadReminderSchema,
  // vendorRating: {
  //   rating: { type: Number, min: 1, max: 5 },
  //   review: String,
  //   ratedAt: Date
  // },
  formName: { type: String, required: true }, // Add formName
  createdDate: { type: Date, default: Date.now },
});

userBookingSchema.index({ "address.location": "2dsphere" });
// ✅ Vendor booking conflict lookup
userBookingSchema.index({
  "assignedProfessional.professionalId": 1,
  "selectedSlot.slotDate": 1,
  "bookingDetails.status": 1,
});

module.exports = mongoose.model("UserBookings", userBookingSchema);
