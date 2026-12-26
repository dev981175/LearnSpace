import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { auth } from "../../lib/auth"
import { isAdmin } from "../../lib/roles"
import AdminPanel from "../../components/admin-panel"

export default async function Page() {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) redirect("/sign-in")
  if (!isAdmin(session.user)) redirect("/")
  return <AdminPanel name={session.user.name} />
}
