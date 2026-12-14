import path from "node:path"

export const UPLOAD_ROOT = process.env.NODE_ENV === "test" && process.env.TEST_UPLOAD_ROOT
  ? path.resolve(/* turbopackIgnore: true */ process.env.TEST_UPLOAD_ROOT)
  : path.resolve(process.cwd(), "uploads")
