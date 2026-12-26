import { NextResponse } from "next/server"
import clientPromise from "../../../lib/mongodb"
import { adminEmail, requireAdmin } from "../../../lib/roles"
import { videoSourcesByCategory } from "../../../lib/course-content"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const fail = (error, status = 400) => NextResponse.json({ error }, { status })
const validDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date || "") && !Number.isNaN(Date.parse(date))

export async function GET(request) {
  try {
    if (!(await requireAdmin(request.headers))) return fail("Admin access only.", 403)
    const date = new URL(request.url).searchParams.get("date")
    if (!validDate(date)) return fail("Choose a valid date.")
    const db = (await clientPromise).db()
    const [users, records, payments, courses, history, workspaces, announcements, assignments] = await Promise.all([
      db.collection("user").find({}, { projection: { name: 1, email: 1 } }).sort({ name: 1 }).toArray(),
      db.collection("learnspace_attendance").find({ date }).toArray(),
      db.collection("learnspace_purchases").find({ paymentMethod: "upi" }).sort({ createdAt: -1 }).limit(100).toArray(),
      db.collection("learnspace_courses").find({}, { projection: { _id: 0 } }).toArray(),
      db.collection("learnspace_attendance").find({}).toArray(),
      db.collection("learnspace_workspaces").find({}, { projection: { enrolled: 1, tasks: 1 } }).toArray(),
      db.collection("learnspace_announcements").find({}).sort({ createdAt: -1 }).limit(30).toArray(),
      db.collection("learnspace_assignments").find({}, { projection: { _id: 0 } }).toArray(),
    ])
    const spaces = new Map(workspaces.map((item) => [String(item._id), item]))
    const stats = (id) => {
      const own = history.filter((item) => item.userId === id)
      const space = spaces.get(id)
      return {
        percent: own.length ? Math.round(own.filter((item) => item.present).length * 100 / own.length) : null,
        enrolled: space?.enrolled?.length || 0,
        done: (space?.tasks || []).filter((task) => task.assigned && task.done).length,
      }
    }
    const marked = new Map(records.map((item) => [item.userId, item.present]))
    const byId = new Map(users.map((user) => [String(user._id), user]))
    return NextResponse.json({
      students: users.filter((user) => user.email.toLowerCase() !== adminEmail).map((user) => ({
        id: String(user._id), name: user.name, email: user.email, present: marked.get(String(user._id)) ?? null, ...stats(String(user._id)),
      })),
      payments: payments.map((item) => ({
        id: item._id, student: byId.get(item.userId)?.email || "Unknown", course: item.courseTitle,
        amount: item.amountInPaise / 100, reference: item.transactionReference, status: item.status,
      })),
      courses,
      announcements: announcements.map((item) => ({ id: item._id, title: item.title, message: item.message })),
      assignments,
    }, { headers: { "Cache-Control": "private, no-store" } })
  } catch {
    return fail("Could not load admin data.", 503)
  }
}

export async function POST(request) {
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin) return fail("Request origin is not allowed.", 403)
    const admin = await requireAdmin(request.headers)
    if (!admin) return fail("Admin access only.", 403)
    const body = await request.json()
    const db = (await clientPromise).db()
    const now = new Date()

    if (body.action === "saveAttendance") {
      const records = Array.isArray(body.records) ? body.records.slice(0, 1000) : []
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
      if (!validDate(body.date) || body.date > tomorrow || !records.length) return fail("Choose a date that is not in the future and mark at least one student.")
      await db.collection("learnspace_attendance").bulkWrite(records.map((item) => ({
        updateOne: {
          filter: { _id: `${body.date}:${String(item.userId)}` },
          update: { $set: { date: body.date, userId: String(item.userId), present: item.present === true, markedBy: admin.email, updatedAt: now } },
          upsert: true,
        },
      })))
    } else if (body.action === "reviewPayment") {
      const approve = body.approve === true
      const purchases = db.collection("learnspace_purchases")
      const purchase = await purchases.findOneAndUpdate(
        { _id: String(body.id), paymentMethod: "upi", status: "pending_manual_verification" },
        { $set: { status: approve ? "paid" : "failed", reviewedBy: admin.email, updatedAt: now, ...(approve ? { paidAt: now } : {}) } },
        { returnDocument: "after" },
      )
      if (!purchase) return fail("This payment was already reviewed.", 409)
      if (approve) await db.collection("learnspace_workspaces").updateOne({ _id: purchase.userId }, { $addToSet: { enrolled: Number(purchase.courseId) } })
    } else if (body.action === "createCourse") {
      const text = (value, max) => String(value || "").trim().slice(0, max)
      const title = text(body.title, 120)
      const category = text(body.category, 40)
      const price = Number(body.price || 0)
      const lessons = text(body.lessons, 4000).split(",").map((item) => item.trim()).filter(Boolean).slice(0, 40)
      if (!title || !videoSourcesByCategory[category] || !lessons.length || !(price === 0 || (price >= 50 && price <= 10000))) {
        return fail("Enter a title, category, lessons, and a price of 0 or ₹50–₹10,000.")
      }
      await db.collection("learnspace_courses").insertOne({
        id: Date.now(), title, category, price, lessons, instructor: text(body.instructor, 100) || admin.name,
        level: "Beginner", duration: "3h 00m", description: text(body.description, 1000), progress: 0,
        color: "art-teal", tag: "New", ...videoSourcesByCategory[category],
      })
    } else if (body.action === "announce") {
      const title = String(body.title || "").trim().slice(0, 120)
      const message = String(body.message || "").trim().slice(0, 1000)
      if (!title || !message) return fail("Enter a title and a message.")
      await db.collection("learnspace_announcements").insertOne({ _id: crypto.randomUUID(), title, message, createdAt: now })
    } else if (body.action === "deleteAnnouncement") {
      await db.collection("learnspace_announcements").deleteOne({ _id: String(body.id) })
    } else if (body.action === "assign") {
      const title = String(body.title || "").trim().slice(0, 120)
      const dueDate = validDate(body.dueDate) ? body.dueDate : null
      if (!title) return fail("Enter an assignment title.")
      await db.collection("learnspace_assignments").insertOne({ id: crypto.randomUUID(), title, course: String(body.course || "General").slice(0, 120), dueDate, priority: "normal", done: false, assigned: true })
    } else if (body.action === "deleteAssignment") {
      const id = String(body.id)
      await db.collection("learnspace_assignments").deleteOne({ id })
      await db.collection("learnspace_workspaces").updateMany({}, { $pull: { tasks: { id } } })
    } else if (body.action === "deleteCourse") {
      const id = Number(body.id)
      if (await db.collection("learnspace_workspaces").findOne({ enrolled: id })) return fail("Students are enrolled in this course, so it cannot be deleted.", 409)
      if (await db.collection("learnspace_purchases").findOne({ courseId: id, status: "pending_manual_verification" })) return fail("Review this course's pending payment first.", 409)
      await db.collection("learnspace_courses").deleteOne({ id })
      await db.collection("learnspace_workspaces").updateMany({}, { $pull: { courses: { id }, savedCourses: id } })
    } else {
      return fail("Unsupported action.")
    }
    return NextResponse.json({ ok: true })
  } catch {
    return fail("Could not save. Please try again.", 503)
  }
}
