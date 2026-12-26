import { NextResponse } from "next/server"
import clientPromise from "../../../lib/mongodb"
import { auth } from "../../../lib/auth"
import { isAdmin } from "../../../lib/roles"

export const dynamic = "force-dynamic"
const fail = (error, status = 400) => NextResponse.json({ error }, { status })
const clean = (value, max) => String(value || "").trim().slice(0, max)
const posts = async () => (await clientPromise).db().collection("learnspace_posts")

export async function GET(request) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) return fail("Sign in to view the community.", 401)
    const me = session.user.id
    const list = await (await posts()).find({}).sort({ createdAt: -1 }).limit(100).toArray()
    return NextResponse.json({ posts: list.map(({ userId, likes, ...p }) => ({
      ...p, likes: likes.length, liked: likes.includes(me), canDelete: userId === me || isAdmin(session.user),
    })) })
  } catch {
    return fail("Could not load posts.", 503)
  }
}

export async function POST(request) {
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin) return fail("Request origin is not allowed.", 403)
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) return fail("Sign in first.", 401)
    const { id: me, name } = session.user
    const body = await request.json()
    const db = await posts()
    const _id = String(body.id)
    const text = clean(body.text, 1000)
    if (body.action === "create") {
      const kind = body.kind === "review" ? "review" : "question"
      const course = clean(body.course, 120)
      const rating = kind === "review" ? Number(body.rating) : null
      if (!text || !course || (kind === "review" && ![1, 2, 3, 4, 5].includes(rating))) return fail("Choose a course and write something.")
      await db.insertOne({ _id: crypto.randomUUID(), kind, course, text, rating, author: name, userId: me, likes: [], replies: [], createdAt: new Date() })
    } else if (body.action === "reply") {
      if (!text) return fail("Write a reply first.")
      await db.updateOne({ _id }, { $push: { replies: { $each: [{ author: name, text }], $slice: -50 } } })
    } else if (body.action === "like") {
      const liked = await db.findOne({ _id, likes: me })
      await db.updateOne({ _id }, liked ? { $pull: { likes: me } } : { $addToSet: { likes: me } })
    } else if (body.action === "delete") {
      await db.deleteOne(isAdmin(session.user) ? { _id } : { _id, userId: me })
    } else return fail("Unsupported action.")
    return NextResponse.json({ ok: true })
  } catch {
    return fail("Could not save. Please try again.", 503)
  }
}
