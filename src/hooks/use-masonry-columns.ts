"use client"

import { useEffect, useMemo, useRef, useState } from "react"

/** The latest items read across the top row in both image and video asset libraries. */
export function useMasonryColumns<T>(items: T[], mounted: boolean, maxColumns = 5, relativeHeight?: (item: T) => number) {
  const masonryRef = useRef<HTMLDivElement>(null)
  const [count, setCount] = useState(2)
  useEffect(() => {
    const element = masonryRef.current
    if (!mounted || !element) return
    function measure() {
      const width = element!.clientWidth
      if (width) setCount(Math.min(maxColumns, width >= 1024 ? 5 : width >= 768 ? 4 : width >= 640 ? 3 : 2))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [mounted, maxColumns])
  const columnLists = useMemo(() => {
    const lists: T[][] = Array.from({ length: count }, () => [])
    const heights = Array<number>(count).fill(0)
    items.forEach((item, index) => {
      const column = relativeHeight ? heights.indexOf(Math.min(...heights)) : index % count
      lists[column]!.push(item)
      if (relativeHeight) heights[column]! += relativeHeight(item)
    })
    return lists
  }, [items, count, relativeHeight])
  return { masonryRef, columnLists }
}
