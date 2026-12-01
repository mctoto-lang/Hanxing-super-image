"use client"

import { useEffect, useMemo, useRef, useState } from "react"

/** The latest items read across the top row in both image and video asset libraries. */
export function useMasonryColumns<T>(items: T[], mounted: boolean) {
  const masonryRef = useRef<HTMLDivElement>(null)
  const [count, setCount] = useState(2)
  useEffect(() => {
    const element = masonryRef.current
    if (!mounted || !element) return
    function measure() {
      const width = element!.clientWidth
      if (width) setCount(width >= 1024 ? 5 : width >= 768 ? 4 : width >= 640 ? 3 : 2)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [mounted])
  const columnLists = useMemo(() => {
    const lists: T[][] = Array.from({ length: count }, () => [])
    items.forEach((item, index) => lists[index % count]!.push(item))
    return lists
  }, [items, count])
  return { masonryRef, columnLists }
}
