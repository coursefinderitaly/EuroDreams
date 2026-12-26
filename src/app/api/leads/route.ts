import { NextResponse } from "next/server";
import { Resend } from "resend";
import { connectToDatabase } from "@/lib/mongodb";
import { Lead } from "@/models/Lead";
import {
  checkRateLimit,
  escapeHtml,
  getClientIp,
  isPlainString,
  isSameOrigin,
  readJsonBody,
  requireJsonRequest,
} from "@/lib/security";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\d{10}$/;

export async function POST(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const contentTypeError = requireJsonRequest(req);
  if (contentTypeError) return contentTypeError;

  const ip = getClientIp(req);
  const limit = checkRateLimit(`leads:${ip}`, 5, 10 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(limit.retryAfter) },
      }
    );
  }

  const body = await readJsonBody(req, 4096);
  if (!body.ok) return body.response;

  const { name, email, phone } = body.value;

  if (
    !isPlainString(name, { min: 2, max: 80 }) ||
    !isPlainString(email, { min: 5, max: 254 }) ||
    !isPlainString(phone, { min: 10, max: 10 })
  ) {
    return NextResponse.json(
      { error: "Invalid input. Please check all fields." },
      { status: 400 }
    );
  }

  const cleanName = name.trim().replace(/\s+/g, " ");
  const cleanEmail = email.trim().toLowerCase();
  const cleanPhone = phone.trim();

  if (!/^[\p{L}\p{M} .'-]+$/u.test(cleanName)) {
    return NextResponse.json(
      { error: "Please enter a valid name." },
      { status: 400 }
    );
  }
  if (!EMAIL_RE.test(cleanEmail) || cleanEmail.includes("..")) {
    return NextResponse.json(
      { error: "Please enter a valid email address." },
      { status: 400 }
    );
  }
  if (!PHONE_RE.test(cleanPhone)) {
    return NextResponse.json(
      { error: "Phone number must be exactly 10 digits." },
      { status: 400 }
    );
  }

  try {
    await connectToDatabase();
    await Lead.create({
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      pdfDownloaded: true,
    });
  } catch {
    console.error("Lead submission failed: database error");
    return NextResponse.json(
      { error: "Unable to save your details right now. Please try again later." },
      { status: 503 }
    );
  }

  // Best-effort welcome email; a delivery failure must not fail the saved lead.
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    try {
      const resend = new Resend(resendKey);
      await resend.emails.send({
        from: "Eurodreams <admissions@eurodreams.com>",
        to: cleanEmail,
        subject: "Here is your Free Italy Scholarship Guide!",
        html: `<p>Hi ${escapeHtml(cleanName)},</p><p>Welcome to Eurodreams. Here is the link to download your guide.</p>`,
      });
    } catch {
      console.error("Lead welcome email failed");
    }
  }

  return NextResponse.json({ success: true }, { status: 201 });
}
