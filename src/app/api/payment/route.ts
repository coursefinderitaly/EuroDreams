import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import {
  checkRateLimit,
  getClientIp,
  isSameOrigin,
  readJsonBody,
  requireJsonRequest,
} from "@/lib/security";

// Server-side allow-list of published prices (in INR).
// Never trust client-supplied amounts; only orders at these prices are created.
const ALLOWED_AMOUNTS = new Set([
  40000, // Admission / Pre-Enrollment / Scholarship / Visa phases
  160000, // End-to-end premium counseling
  15000, // Document correction
  30000, // IMAT
  10000, // English / Entrance / Language
  5000, // Attestation per document
  7000, // Insurance
]);

export async function POST(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const contentTypeError = requireJsonRequest(req);
  if (contentTypeError) return contentTypeError;

  const ip = getClientIp(req);
  const limit = checkRateLimit(`payment:${ip}`, 10, 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfter) } }
    );
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    return NextResponse.json(
      { error: "Payments are not configured." },
      { status: 503 }
    );
  }

  const body = await readJsonBody(req, 2048);
  if (!body.ok) return body.response;

  const { amount, currency } = body.value;

  if (
    typeof amount !== "number" ||
    !Number.isInteger(amount) ||
    amount <= 0 ||
    amount > 500000 ||
    !ALLOWED_AMOUNTS.has(amount)
  ) {
    return NextResponse.json({ error: "Invalid amount" }, { status: 400 });
  }

  if (currency !== undefined && currency !== "INR") {
    return NextResponse.json({ error: "Invalid currency" }, { status: 400 });
  }

  try {
    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const order = await razorpay.orders.create({
      amount: amount * 100, // Razorpay works in paise
      currency: "INR",
      receipt: `rcpt_${Date.now().toString(36)}`,
    });

    return NextResponse.json(
      { success: true, order: { id: order.id, amount: order.amount, currency: order.currency } },
      { status: 200 }
    );
  } catch {
    console.error("Razorpay order creation failed");
    return NextResponse.json(
      { error: "Payment initialization failed" },
      { status: 502 }
    );
  }
}
