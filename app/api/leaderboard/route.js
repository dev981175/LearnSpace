import { NextResponse } from "next/server"
import clientPromise from "../../../lib/mongodb"
import { auth } from "../../../lib/auth"
import { adminEmail } from "../../../lib/roles"

export const dynamic = "force-dynamic"

export async function GET(request) {
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (!session?.user) return NextResponse.json({ error: "Sign in to see the leaderboard." }, { status: 401 })
    const db = (await clientPromise).db()
    const [users, spaces] = await Promise.all([
      db.collection("user").find({}, { projection: { name: 1, email: 1 } }).toArray(),
      db.collection("learnspace_workspaces").find({}, { projection: { completedLessons: 1, studySessions: 1 } }).toArray(),
    ])
    const byId = new Map(spaces.map((s) => [String(s._id), s]))
    const rows = users.filter((u) => u.email.toLowerCase() !== adminEmail).map((u) => {
      const space = byId.get(String(u._id))
      const lessons = Object.values(space?.completedLessons || {}).reduce((n, list) => n + list.length, 0)
      const minutes = Math.round((space?.studySessions || []).reduce((n, s) => n + s.seconds, 0) / 60)
      return { name: u.name, lessons, minutes, points: lessons * 50 + minutes, you: String(u._id) === session.user.id }
    }).sort((a, b) => b.points - a.points).map((row, i) => ({ ...row, rank: i + 1 }))
    return NextResponse.json({ rows })
  } catch {
    return NextResponse.json({ error: "Could not load the leaderboard." }, { status: 503 })
  }
}
