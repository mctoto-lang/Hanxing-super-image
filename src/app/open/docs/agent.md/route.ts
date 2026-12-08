import { agentGuide } from "@/lib/open-platform/documentation"

export function GET() {
  return new Response(agentGuide(), { headers: { "Content-Type": "text/markdown; charset=utf-8" } })
}
