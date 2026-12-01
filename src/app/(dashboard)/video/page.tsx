import { redirect } from "next/navigation"

import { VIDEO_LANDING_URL } from "@/components/sidebar/sidebar-data"

export const dynamic = "force-dynamic"

export default function VideoRedirectPage() {
  redirect(VIDEO_LANDING_URL)
}
