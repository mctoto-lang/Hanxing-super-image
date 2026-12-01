export const THEME_KINDS = ["pain", "strength", "scenario", "request", "opportunity"] as const
export type ThemeKind = (typeof THEME_KINDS)[number]
export const THEME_LABELS: Record<ThemeKind, string> = {
  pain: "用户痛点",
  strength: "认可卖点",
  scenario: "使用场景",
  request: "明确需求",
  opportunity: "产品机会",
}
export interface ReviewClassification {
  reviewId: string
  sentiment: "positive" | "neutral" | "negative"
  purchaseIntent: boolean
  question: boolean
}
export interface EvidenceTheme {
  id: string
  kind: ThemeKind
  title: string
  explanation: string
  suggestion: string
  reviewIds: string[]
  count: number
  percent: number
}
export interface ReviewReportData {
  headline: string
  themes: EvidenceTheme[]
  classifications: ReviewClassification[]
  sentiment: { positive: number; neutral: number; negative: number }
  purchaseIntentCount: number
  questionCount: number
  warnings: string[]
}
export interface ReportScope {
  maxReviews: number
  dateFrom?: string
  dateTo?: string
  rating?: number
}
