import { randomUUID } from "node:crypto"
import { headers } from "next/headers"
import { NextResponse } from "next/server"
import { auth } from "../../../lib/auth"
import clientPromise from "../../../lib/mongodb"
import { catalogPricesInr, defaultWorkspace } from "../../../lib/workspace-defaults"
import { videoSourcesByCategory, practiceQuestionsByCategory } from "../../../lib/course-content"
import { practiceAnswerKeysByCategory } from "../../../lib/course-answer-key"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function jsonError(message, status) {
  return NextResponse.json({ error: message }, { status })
}

function safeText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : ""
}

function getQuestionSet(course) {
  return course?.title === "Database Systems"
    ? practiceQuestionsByCategory.Database
    : practiceQuestionsByCategory[course?.category]
}

async function getWorkspaceCollection() {
  const client = await clientPromise
  return client.db().collection("learnspace_workspaces")
}

async function ensureWorkspace(collection, userId) {
  await collection.updateOne(
    { _id: userId },
    { $setOnInsert: { ...structuredClone(defaultWorkspace), _id: userId, userId, createdAt: new Date() } },
    { upsert: true },
  )
}

async function readWorkspace(collection, userId) {
  const db = (await clientPromise).db()
  const [workspace, records, announcements] = await Promise.all([
    collection.findOne({ _id: userId }),
    db.collection("learnspace_attendance").find({ userId }).sort({ date: 1 }).toArray(),
    db.collection("learnspace_announcements").find({}).sort({ createdAt: -1 }).limit(5).toArray(),
  ])
  if (!workspace) throw new Error("Workspace initialization failed")
  const { _id, userId: storedUserId, createdAt, updatedAt, completedLessons, ...data } = workspace
  const courses = (data.courses || []).map((course) => {
    const source = videoSourcesByCategory[course.title === "Database Systems" ? "Database" : course.category] || videoSourcesByCategory.Development
    return { ...source, ...course, price: Object.hasOwn(catalogPricesInr, course.id) ? catalogPricesInr[course.id] : Number.isFinite(course.price) && course.price > 0 ? course.price : 0, videoId: course.videoId || source.videoId, videoTitle: course.videoTitle || source.videoTitle, videoChannel: course.videoChannel || source.videoChannel }
  })
  return {
    ...data,
    announcements: announcements.map((item) => ({ id: item._id, title: item.title, message: item.message })),
    // Attendance comes only from records that the admin saved.
    attendance: records.filter((item) => item.present).map((item) => item.date),
    absences: records.filter((item) => !item.present).map((item) => item.date),
    courses,
    completedLessons: completedLessons || {},
    studySessions: Array.isArray(data.studySessions) ? data.studySessions : [],
    flashcards: Array.isArray(data.flashcards) ? data.flashcards : [],
  }
}

async function getSession(requestHeaders) {
  return auth.api.getSession({ headers: requestHeaders || await headers() })
}

export async function GET(request) {
  try {
    const session = await getSession(request.headers)
    if (!session?.user?.id) return jsonError("Sign in to access your learning workspace.", 401)

    const collection = await getWorkspaceCollection()
    const db = (await clientPromise).db()
    const [stored, shared, assignments] = await Promise.all([
      collection.findOne({ _id: session.user.id }, { projection: { "courses.id": 1, "tasks.id": 1 } }),
      db.collection("learnspace_courses").find({}, { projection: { _id: 0 } }).toArray(),
      db.collection("learnspace_assignments").find({}, { projection: { _id: 0 } }).toArray(),
    ])
    if (!stored) await ensureWorkspace(collection, session.user.id)
    const have = new Set((stored?.courses || defaultWorkspace.courses).map((course) => Number(course.id)))
    const added = [...defaultWorkspace.courses, ...shared].filter((course) => !have.has(course.id))
    if (added.length) await collection.updateOne({ _id: session.user.id }, { $push: { courses: { $each: added } } })
    const haveTasks = new Set((stored?.tasks || []).map((task) => String(task.id)))
    const newTasks = assignments.filter((task) => !haveTasks.has(task.id))
    if (newTasks.length) await collection.updateOne({ _id: session.user.id }, { $push: { tasks: { $each: newTasks } } })
    return NextResponse.json(await readWorkspace(collection, session.user.id), {
      headers: { "Cache-Control": "private, no-store" },
    })
  } catch {
    return jsonError("Could not load your learning workspace. Please try again.", 503)
  }
}

export async function POST(request) {
  const origin = request.headers.get("origin")
  if (!origin || origin !== new URL(request.url).origin) return jsonError("Request origin is not allowed.", 403)

  const contentLength = Number(request.headers.get("content-length") || 0)
  if (contentLength > 32000) return jsonError("Request is too large.", 413)

  try {
    const session = await getSession(request.headers)
    if (!session?.user?.id) return jsonError("Sign in to update your learning workspace.", 401)

    let body
    try {
      body = await request.json()
    } catch {
      return jsonError("Request body must be valid JSON.", 400)
    }

    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.action !== "string") {
      return jsonError("A valid workspace action is required.", 400)
    }

    const userId = session.user.id
    const collection = await getWorkspaceCollection()
    let workspace = await collection.findOne({ _id: userId })
    if (!workspace) {
      await ensureWorkspace(collection, userId)
      workspace = await collection.findOne({ _id: userId })
    }
    if (!workspace) return jsonError("Learning workspace not found.", 404)
    const updateOptions = { $set: { updatedAt: new Date() } }
    let quizResult = null

    if (body.action === "submitPracticeAnswer") {
      const courseId = Number(body.courseId)
      const lessonIndex = Number(body.lessonIndex)
      const course = workspace.courses.find((item) => item.id === courseId)
      const questions = getQuestionSet(course)
      const answerKeys = practiceAnswerKeysByCategory[course?.title === "Database Systems" ? "Database" : course?.category]
      const questionIndexes = questions?.length ? Array.from({ length: Math.min(3, questions.length) }, (_, offset) => (lessonIndex + offset) % questions.length) : []
      const validAnswers = Array.isArray(body.answers) && body.answers.length === questionIndexes.length && body.answers.every((answer) => Number.isSafeInteger(answer))
      if (!course || !workspace.enrolled.includes(courseId) || !Number.isSafeInteger(lessonIndex) || lessonIndex < 0 || lessonIndex >= course.lessons.length || !questions?.length || !validAnswers || body.answers.some((answer, index) => answer < 0 || answer >= questions[questionIndexes[index]].options.length)) {
        return jsonError("Choose an enrolled course, lesson, and an answer for each practice question.", 400)
      }
      const score = questionIndexes.reduce((correct, questionIndex, index) => correct + (body.answers[index] === answerKeys?.[questionIndex] ? 1 : 0), 0)
      const passed = score >= Math.ceil(questionIndexes.length * 0.67)
      if (passed) {
        const previous = Array.isArray(workspace.completedLessons?.[courseId]) ? workspace.completedLessons[courseId].map(Number) : []
        const completed = new Set([...previous, lessonIndex])
        const legacyCompleted = Math.round(course.lessons.length * (Number(course.progress) || 0) / 100)
        const progress = Math.max(Number(course.progress) || 0, Math.round((Math.max(completed.size, legacyCompleted) / course.lessons.length) * 100))
        await collection.updateOne(
          { _id: userId, "courses.id": courseId },
          {
            $addToSet: { [`completedLessons.${courseId}`]: lessonIndex },
            $max: { "courses.$.progress": progress },
            ...updateOptions,
          },
        )
      }
      quizResult = { passed, score, total: questionIndexes.length, lessonIndex }
    } else if (body.action === "enroll") {
      const courseId = Number(body.courseId)
      const course = workspace.courses.find((item) => item.id === courseId)
      if (!Number.isSafeInteger(courseId) || !course) {
        return jsonError("Choose a valid course to enroll in.", 400)
      }
      if (Number(course.price) > 0) {
        return jsonError("This course requires verified payment before enrollment. Pay by UPI QR from the course page.", 402)
      }
      await collection.updateOne({ _id: userId }, { $addToSet: { enrolled: courseId }, ...updateOptions })
    } else if (body.action === "toggleSavedCourse") {
      const courseId = Number(body.courseId)
      if (!Number.isSafeInteger(courseId) || !workspace.courses.some((course) => course.id === courseId)) {
        return jsonError("Choose a valid course to save.", 400)
      }
      const savedCourses = Array.isArray(workspace.savedCourses) ? workspace.savedCourses : []
      if (savedCourses.includes(courseId)) {
        await collection.updateOne({ _id: userId }, { $pull: { savedCourses: courseId }, ...updateOptions })
      } else {
        await collection.updateOne({ _id: userId }, { $addToSet: { savedCourses: courseId }, ...updateOptions })
      }
    } else if (body.action === "toggleTask") {
      if (!(["string", "number"].includes(typeof body.taskId))) return jsonError("Assignment not found.", 404)
      const task = workspace.tasks.find((item) => String(item.id) === String(body.taskId))
      if (!task) return jsonError("Assignment not found.", 404)
      await collection.updateOne(
        { _id: userId, "tasks.id": task.id },
        { $set: { "tasks.$.done": !task.done, updatedAt: new Date() } },
      )
    } else if (body.action === "recordStudySession") {
      const seconds = Number(body.seconds)
      const courseId = body.courseId == null || body.courseId === "" ? null : Number(body.courseId)
      if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > 14400) {
        return jsonError("Study sessions must be between 30 seconds and 4 hours.", 400)
      }
      if (courseId !== null && (!Number.isSafeInteger(courseId) || !workspace.enrolled.includes(courseId))) {
        return jsonError("Choose one of your enrolled courses for this study session.", 400)
      }
      const session = {
        id: randomUUID(),
        seconds,
        courseId,
        completedAt: new Date().toISOString(),
      }
      await collection.updateOne(
        { _id: userId },
        { $push: { studySessions: { $each: [session], $slice: -100 } }, ...updateOptions },
      )
    } else if (body.action === "updateCourseNote") {
      const courseId = Number(body.courseId)
      const note = typeof body.note === "string" ? body.note.trim() : null
      const course = workspace.courses.find((item) => item.id === courseId)
      if (!course || !workspace.enrolled.includes(courseId)) {
        return jsonError("Choose one of your enrolled courses to save notes.", 400)
      }
      if (note === null || note.length > 8000) {
        return jsonError("Course notes must be text no longer than 8,000 characters.", 400)
      }
      await collection.updateOne(
        { _id: userId },
        { $set: { [`notes.${courseId}`]: note, updatedAt: new Date() } },
      )
    } else if (body.action === "createFlashcard") {
      const courseId = Number(body.courseId)
      const front = safeText(body.front, 500)
      const back = safeText(body.back, 2000)
      const flashcardCount = Array.isArray(workspace.flashcards) ? workspace.flashcards.length : 0
      if (!Number.isSafeInteger(courseId) || !workspace.enrolled.includes(courseId) || !workspace.courses.some((course) => course.id === courseId) || !front || !back || flashcardCount >= 500) {
        return jsonError("Choose an enrolled course and provide a prompt and answer. Your library can hold up to 500 cards.", 400)
      }
      const flashcard = { id: randomUUID(), courseId, front, back, intervalDays: 0, repetitions: 0, dueAt: new Date().toISOString(), createdAt: new Date().toISOString(), lastReviewedAt: null, lastRating: null }
      await collection.updateOne({ _id: userId }, { $push: { flashcards: flashcard }, ...updateOptions })
    } else if (body.action === "reviewFlashcard") {
      const flashcardId = safeText(body.flashcardId, 36)
      const rating = safeText(body.rating, 10)
      const flashcard = (workspace.flashcards || []).find((card) => card.id === flashcardId)
      if (!flashcard || !workspace.enrolled.includes(Number(flashcard.courseId)) || !Number.isFinite(Date.parse(flashcard.dueAt)) || Date.parse(flashcard.dueAt) > Date.now() || !["again", "hard", "good", "easy"].includes(rating)) {
        return jsonError("Choose one of your due flashcards and a valid recall rating.", 400)
      }
      const currentInterval = Number.isFinite(flashcard.intervalDays) ? flashcard.intervalDays : 0
      const repetitions = Number.isSafeInteger(flashcard.repetitions) ? flashcard.repetitions : 0
      const intervalDays = rating === "again" ? 0 : rating === "hard" ? Math.max(1, Math.round((currentInterval || 1) * 1.3)) : rating === "good" ? (repetitions === 0 ? 1 : Math.min(180, Math.max(1, Math.round((currentInterval || 1) * 2)))) : (repetitions === 0 ? 3 : Math.min(365, Math.max(1, Math.round((currentInterval || 1) * 2.5))))
      const delayMs = rating === "again" ? 10 * 60 * 1000 : intervalDays * 24 * 60 * 60 * 1000
      const now = new Date()
      await collection.updateOne(
        { _id: userId, "flashcards.id": flashcardId },
        { $set: { "flashcards.$.intervalDays": intervalDays, "flashcards.$.repetitions": rating === "again" ? 0 : repetitions + 1, "flashcards.$.dueAt": new Date(now.getTime() + delayMs).toISOString(), "flashcards.$.lastReviewedAt": now.toISOString(), "flashcards.$.lastRating": rating, updatedAt: now } },
      )
    } else {
      return jsonError("Unsupported workspace action.", 400)
    }

    return NextResponse.json({
      ...await readWorkspace(collection, userId),
      ...(quizResult ? { quizResult } : {}),
    }, {
      headers: { "Cache-Control": "private, no-store" },
    })
  } catch {
    return jsonError("Could not save your learning workspace. Please try again.", 503)
  }
}
