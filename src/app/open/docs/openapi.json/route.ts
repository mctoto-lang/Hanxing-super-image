import { makeOpenApi } from "@/lib/open-platform/documentation"

export function GET() {
  return Response.json(makeOpenApi())
}
