import { NextResponse } from "next/server"
import { auth } from "../../../lib/auth"
import clientPromise from "../../../lib/mongodb"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user?.id) return NextResponse.json({ error: "Sign in to view your purchases." }, { status: 401 })
    const client = await clientPromise
    const purchases = await client.db().collection("learnspace_purchases")
      .find({ userId: session.user.id, status: { $ne: "creating" } })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray()
    return NextResponse.json(purchases.map((item) => ({
      id: item._id,
      courseId: item.courseId,
      courseTitle: item.courseTitle || null,
      amount: (item.amountInPaise ?? item.amountInCents ?? 0) / 100,
      discount: (item.discountInPaise || 0) / 100,
      coupon: item.coupon || null,
      method: item.paymentMethod,
      status: item.status,
      paymentId: item.razorpayPaymentId || item.transactionReference || null,
      createdAt: item.createdAt,
      paidAt: item.paidAt || null,
    })), { headers: { "Cache-Control": "private, no-store" } })
  } catch {
    return NextResponse.json({ error: "Could not load your purchases." }, { status: 503 })
  }
}
