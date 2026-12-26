import { NextResponse } from "next/server"
import { auth } from "../../../lib/auth"
import clientPromise from "../../../lib/mongodb"
import { catalogPricesInr } from "../../../lib/workspace-defaults"
import { applyCoupon, coupons, normalizeCoupon } from "../../../lib/coupons"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function jsonError(message, status) {
  return NextResponse.json({ error: message }, { status })
}

async function parseRequest(request) {
  const origin = request.headers.get("origin")
  if (!origin || origin !== new URL(request.url).origin) return { error: jsonError("Request origin is not allowed.", 403) }
  if (Number(request.headers.get("content-length") || 0) > 8000) return { error: jsonError("Request is too large.", 413) }
  try {
    const body = await request.json()
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: jsonError("A valid checkout action is required.", 400) }
    return { body }
  } catch {
    return { error: jsonError("Request body must be valid JSON.", 400) }
  }
}

// Resolves the course and the server-side price for the signed-in learner.
async function resolveCoursePrice(database, user, courseId, couponCode) {
  if (!Number.isSafeInteger(courseId)) return { error: jsonError("Choose a valid course.", 400) }
  const workspace = await database.collection("learnspace_workspaces").findOne({ _id: user.id })
  const course = workspace?.courses?.find((item) => Number(item.id) === courseId)
  if (!course) return { error: jsonError("Course not found in your learning catalog.", 404) }
  if (workspace.enrolled?.includes(courseId)) return { error: jsonError("You are already enrolled in this course.", 409) }
  const coursePriceInr = Object.hasOwn(catalogPricesInr, courseId) ? catalogPricesInr[courseId] : Number(course.price)
  const baseInPaise = Math.round(coursePriceInr * 100)
  if (!Number.isSafeInteger(baseInPaise) || baseInPaise < 5000 || baseInPaise > 1000000) {
    return { error: jsonError("Paid course prices must be between ₹50 and ₹10,000.", 400) }
  }
  const priced = applyCoupon(baseInPaise, couponCode)
  if (priced.error) return { error: jsonError(priced.error, 400) }
  return { course, baseInPaise, ...priced }
}

async function quote(body, user) {
  const client = await clientPromise
  const resolved = await resolveCoursePrice(client.db(), user, Number(body.courseId), body.coupon)
  if (resolved.error) return resolved.error
  return NextResponse.json({
    baseAmount: resolved.baseInPaise / 100,
    discount: resolved.discountInPaise / 100,
    total: resolved.amountInPaise / 100,
    coupon: resolved.coupon,
    couponLabel: resolved.coupon ? coupons[resolved.coupon].label : null,
  }, { headers: { "Cache-Control": "private, no-store" } })
}

async function submitUpiPayment(body, user) {
  const courseId = Number(body.courseId)
  const requestId = typeof body.requestId === "string" ? body.requestId : ""
  const transactionReference = typeof body.transactionReference === "string" ? body.transactionReference.trim() : ""
  if (!uuidPattern.test(requestId) || !/^\d{12}$/.test(transactionReference)) {
    return jsonError("Choose a valid course, checkout attempt, and 12-digit UPI reference (UTR).", 400)
  }

  const client = await clientPromise
  const database = client.db()
  const resolved = await resolveCoursePrice(database, user, courseId, body.coupon)
  if (resolved.error) return resolved.error
  const { course, amountInPaise, coupon, discountInPaise } = resolved

  const purchases = database.collection("learnspace_purchases")
  const matches = (item) => item?.userId === user.id && Number(item.courseId) === courseId && item.amountInPaise === amountInPaise && item.currency === "inr" && item.paymentMethod === "upi" && item.transactionReference === transactionReference
  let purchase = await purchases.findOne({ _id: requestId })
  if (purchase && !matches(purchase)) return jsonError("This checkout attempt cannot be reused for a different payment.", 409)
  if (purchase?.status === "paid") return jsonError("This course purchase has already been completed.", 409)
  if (!purchase) {
    const clash = await purchases.findOne({ paymentMethod: "upi", status: { $ne: "failed" }, $or: [{ transactionReference }, { userId: user.id, courseId }] })
    if (clash) return jsonError("This reference was already used, or a payment for this course is already waiting for review.", 409)
    try {
      await purchases.insertOne({
        _id: requestId,
        userId: user.id,
        courseId,
        courseTitle: String(course.title).slice(0, 120),
        amountInPaise,
        discountInPaise,
        coupon,
        currency: "inr",
        paymentMethod: "upi",
        transactionReference,
        status: "pending_manual_verification",
        livemode: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    } catch (error) {
      if (error?.code !== 11000) throw error
      if (!matches(await purchases.findOne({ _id: requestId }))) return jsonError("This checkout attempt cannot be reused for a different payment.", 409)
    }
  }
  return NextResponse.json({ status: "pending_manual_verification" }, { headers: { "Cache-Control": "private, no-store" } })
}

export async function POST(request) {
  const parsed = await parseRequest(request)
  if (parsed.error) return parsed.error

  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user?.id) return jsonError("Sign in to complete a course purchase.", 401)
    const { action } = parsed.body
    if (action === "quote") return await quote(parsed.body, session.user)
    if (action === "submit_upi") return await submitUpiPayment(parsed.body, session.user)
    return jsonError("Unsupported checkout action.", 400)
  } catch {
    return jsonError("Could not complete the checkout request. Please try again.", 503)
  }
}
