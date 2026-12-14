"use client"

import { searchProductsAction } from "@/server/actions/inventory"
import { SearchPicker } from "./search-picker"

/**
 * 货号选择器（Command 搜索面板）：图+货号+款名+实时库存，
 * 建生产单/出入库/调拨共用。
 */

export interface PickedProduct {
  id: string
  productCode: string
  name: string
  imageUrl: string | null
  totalQty: number
  /** 条码预贴标记（false=未预贴；建生产单时辅料「条码」默认勾选） */
  barcodePrePasted?: boolean
}

function productOption(product: PickedProduct) {
  return {
    id: product.id,
    label: product.productCode,
    description: product.name,
    imageUrl: product.imageUrl,
    detail: `库存 ${product.totalQty}`,
    product,
  }
}

async function searchProducts(query: string, activeProductionOnly = false) {
  const result = await searchProductsAction({ q: query, limit: 30, activeProductionOnly })
  return result.ok ? result.rows.map(productOption) : []
}

const searchActiveProducts = (query: string) => searchProducts(query, true)

export function ProductPicker({
  value,
  onChange,
  activeProductionOnly,
  placeholder = "搜索货号 / 款名",
  className,
}: {
  value: PickedProduct | null
  onChange: (p: PickedProduct | null) => void
  activeProductionOnly?: boolean
  placeholder?: string
  className?: string
}) {
  return (
    <SearchPicker
      selected={value ? productOption(value) : null}
      options={activeProductionOnly ? searchActiveProducts : searchProducts}
      onSelect={option => onChange(option.product)}
      placeholder={placeholder}
      searchPlaceholder="输入货号或款名搜索"
      emptyText={activeProductionOnly ? "未找到匹配的在产货号" : "未找到匹配货号"}
      className={className}
    />
  )
}
