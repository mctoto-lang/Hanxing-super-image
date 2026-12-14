/**
 * 独立队列消费者 worker（手册 §5.4 / §5.6）
 *
 * 周期性消费队列：生图任务（Redis 队列）+ 对话任务（DB 表）+ 工作台
 * Agent 任务（workspace_agent_job 表）；
 * 另含低频服务可用性采样循环（5 分钟，见 statusLoop）与工作台 Agent
 * 崩溃恢复独立循环（60 秒，长任务阻塞主轮询时其他企业仍能被恢复）。
 * 解决「任务永久卡在 queued」——补齐队列消费者的触发器，与 Web 进程解耦，
 * 避免长耗时 AI 任务拖累用户请求响应。
 *
 * 运行：
 *   开发：pnpm worker（tsx watch 热重载）或 pnpm dev:all（web + worker 同启）
 *   生产：docker compose up（worker 服务：npx tsx scripts/worker.ts）
 *
 * 设计要点：
 *   - .env 加载必须早于 import processor（后者会触发 env.ts 校验），故用同步
 *     loadEnvFile + 动态 import（静态 import 会被提升到 loadEnvFile 之前）。
 *   - 生图队列用常驻滑动窗口循环（任务完成即补位，慢任务不阻塞后续任务，
 *     高并发下吞吐稳定）；其余队列保持 while+sleep 串行轮询。各循环
 *     async IO 交错，互不阻塞。
 *   - 单轮异常不退出（catch 后继续下一轮），保证长期可用。
 *   - SIGINT/SIGTERM 优雅退出：置 running=false，生图循环等待在途任务结束后
 *     退出，其余循环当前轮结束后退出。
 */

// 先加载本地 .env（开发），生产靠容器注入 env；文件不存在时忽略。
// 必须在任何 import 之前执行，故放在文件顶部、processor 用动态 import。
try {
  process.loadEnvFile()
} catch {
  // .env 不存在时忽略（生产环境靠容器注入 env）
}

import os from "node:os"

// 韧性兜底：各消费循环自带 try/catch，但循环外偶发的未处理拒绝
// （如 Redis 重连、fire-and-forget 任务）会让 Node 直接 exit(1) 且不留
// 日志（worker 常驻进程静默消失）。这里统一记录后继续运行；
// uncaughtException 属不可恢复状态，记录后带码退出由容器/守护拉起。
process.on("unhandledRejection", (reason) => {
  console.error("[worker] 未处理的 Promise 拒绝（已忽略，继续运行）:", reason)
})
process.on("uncaughtException", (err) => {
  console.error("[worker] 未捕获异常，进程即将退出:", err)
  process.exit(1)
})

void (async () => {
  try {
    // 动态 import：确保上面 loadEnvFile 在 env.ts 校验之前完成
    const { processQueueContinuous } = await import("@/lib/queue/processor")
    const { processChatQueueOnce } = await import("@/lib/queue/chat-processor")
    const {
      processWorkspaceAgentQueueOnce,
      recoverStaleWorkspaceAgentJobs,
      cleanupTerminalWorkspaceAgentJobs,
    } = await import("@/lib/queue/workspace-agent-processor")
    const { syncMockupJobs } = await import("@/server/services/mockup-service")
    const { sampleAllServices } = await import("@/server/services/status-service")

    const interval = Number(process.env.QUEUE_POLL_INTERVAL_MS) || 2000

    const { startWorkerHealth } = await import("@/lib/queue/worker-health")
    const health = startWorkerHealth(interval)
    const wakeups = new Set<() => void>()
    let running = true
    const shutdown = (sig: string) => {
      if (!running) return
      console.log(`[worker] 收到 ${sig}，等待当前轮结束后退出...`)
      running = false
      for (const wake of wakeups) wake()
      setTimeout(() => {
        console.error("[worker] 收尾超过 90 秒，退出并保留未完成任务的处理记录")
        process.exit(1)
      }, 90_000).unref()
    }
    process.on("SIGINT", () => shutdown("SIGINT"))
    process.on("SIGTERM", () => shutdown("SIGTERM"))

    const sleep = (ms: number) => new Promise<void>(resolve => {
      if (!running) return resolve()
      const wake = () => { clearTimeout(timer); wakeups.delete(wake); resolve() }
      const timer = setTimeout(wake, ms)
      wakeups.add(wake)
    })

    console.log(
      `[worker] 队列消费者启动（主机 ${os.hostname()}，间隔 ${interval}ms，消费生图、视频、对话及工作台 Agent 队列）`,
    )

    type LoopResult = { processed: number; failed: number }[]

    // 通用消费循环：单个队列独立 while+sleep 串行
    const runLoop = async (
      name: string,
      consume: () => Promise<LoopResult>,
    ): Promise<void> => {
      while (running) {
        try {
          const results = await health.run(name, interval, consume)
          const total = results.reduce((s, r) => s + r.processed + r.failed, 0)
          if (total > 0) {
            console.log(`[worker:${name}] 本轮消费: ${JSON.stringify(results)}`)
          }
        } catch (err) {
          // 单轮异常不退出，下一轮继续
          console.error(
            `[worker:${name}] 消费循环异常:`,
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(interval)
      }
    }

    // 生图：常驻滑动窗口（完成即补位） + 对话：轮询循环，双队列并行消费
    // 服务可用性采样：低频（5 分钟），平台 + 全部企业 PS-API/AI 端点 upsert 当日样本
    const statusSampleInterval = 5 * 60 * 1000
    const statusLoop = async (): Promise<void> => {
      while (running) {
        try {
          const r = await health.run("status", statusSampleInterval, sampleAllServices)
          console.log(
            `[worker:status] 采样完成: system=${r.system}, storage=${r.storage.configured ? r.storage.status : "未配置"}, ps-api ${r.psApi.sampled}/${r.psApi.total}${r.psApi.errors ? `（失败 ${r.psApi.errors}）` : ""}, ai ${r.ai.sampled}/${r.ai.enterprises}, chat ${r.chat.sampled}/${r.chat.enterprises}`,
          )
        } catch (err) {
          console.error(
            "[worker:status] 采样循环异常:",
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(statusSampleInterval)
      }
    }

    // 工作台 Agent 崩溃恢复独立循环：write_prompts 长任务（全套分批撰写）
    // 会阻塞 workspace-agent 主轮询，独立通道保证 stale job 恢复不被卡死；
    // 顺带低频执行终态 job 行清理（保留期见 TERMINAL_JOB_RETENTION_MS）
    const { cleanAbandonedImageTransfers } = await import("@/lib/storage/generation-result")
    const agentRecoveryInterval = 60 * 1000
    const workspaceAgentRecoveryLoop = async (): Promise<void> => {
      while (running) {
        try {
          await health.run("maintenance", agentRecoveryInterval, async () => {
            await recoverStaleWorkspaceAgentJobs()
            await cleanupTerminalWorkspaceAgentJobs()
            await cleanAbandonedImageTransfers()
          })
        } catch (err) {
          console.error(
            "[worker:workspace-agent-recovery] 恢复循环异常:",
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(agentRecoveryInterval)
      }
    }

    // 订阅套餐周期发放：扫描到期未发放的订阅，把套餐积分发到企业池
    // （幂等由 plan_credit_grant 唯一索引保证；企业停用期间跳过，恢复后按锚点补发）
    const { grantAllDueSubscriptions } = await import(
      "@/server/services/subscription-service"
    )
    const subscriptionPollInterval =
      Number(process.env.SUBSCRIPTION_POLL_INTERVAL_MS) || 60_000
    const subscriptionLoop = async (): Promise<void> => {
      while (running) {
        try {
          const results = await health.run("subscription", subscriptionPollInterval, () => grantAllDueSubscriptions())
          for (const r of results) {
            const credits = r.results.reduce((s, g) => s + g.creditsGranted, 0)
            if (credits > 0) {
              console.log(
                `[worker:subscription] 企业 ${r.enterpriseId} 周期发放 ${credits} 积分（${r.results.length} 期）`,
              )
            }
          }
        } catch (err) {
          console.error(
            "[worker:subscription] 发放循环异常:",
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(subscriptionPollInterval)
      }
    }

    // TEMU 官方 API 数据同步：常规轮低频（默认 15 分钟）遍历启用同步的店铺，
    // 串行拉商品/生命周期/销售/售罄四源（3 qps 限速在 client 内）；
    // syncDueStores 内部按 lastSyncAt 节流，手动同步过的店铺本轮自动跳过。
    // 「立即同步」=置 sync_requested_at 排队标记，由本循环认领后台执行
    // （同步耗时数分钟，不能在 HTTP 请求内等待），故外层按 tick 短轮询
    const { syncDueStores } = await import("@/server/services/temu-sync")
    const temuSyncInterval = Number(process.env.TEMU_SYNC_INTERVAL_MS) || 15 * 60 * 1000
    const temuSyncTick = Number(process.env.TEMU_SYNC_TICK_MS) || 30 * 1000
    const temuSyncLoop = async (): Promise<void> => {
      while (running) {
        try {
          const outcomes = await health.run("temu-sync", temuSyncTick, () => syncDueStores(temuSyncInterval, { running: () => running, wait: sleep }))
          for (const o of outcomes) {
            if (o.skipped) {
              console.log(`[worker:temu-sync] 店铺 ${o.storeId} 跳过：${o.skipped}`)
            } else if (o.status) {
              const summary = Object.entries(o.status.sources)
                .map(([k, v]) => `${k}:${v.ok ? v.count ?? 0 : "失败"}`)
                .join(" ")
              console.log(
                `[worker:temu-sync] 店铺 ${o.storeId} 同步${o.status.ok ? "完成" : "部分失败"}：${summary}`,
              )
            }
          }
        } catch (err) {
          console.error(
            "[worker:temu-sync] 同步循环异常:",
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(temuSyncTick)
      }
    }

    // 库存日快照：每小时落当日 货号×仓 存量（当日存在则更新为最新，次日自然冻结）；
    // 趋势/收发存期初/缺货统计的底座（无库存数据的企业为 0 行空跑）
    const { runDailyInventorySnapshots } = await import(
      "@/server/services/inventory-snapshot"
    )
    const inventorySnapshotInterval = 60 * 60 * 1000
    const inventorySnapshotLoop = async (): Promise<void> => {
      while (running) {
        try {
          const count = await health.run("inventory-snapshot", inventorySnapshotInterval, () => runDailyInventorySnapshots())
          if (count > 0) {
            console.log(`[worker:inventory-snapshot] 当日快照已更新 ${count} 行`)
          }
        } catch (err) {
          console.error(
            "[worker:inventory-snapshot] 快照循环异常:",
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(inventorySnapshotInterval)
      }
    }

    // 选品工具 Apify 抓取：启动（认领+startActorRun）与收割（轮询+入库+结算）
    // 双循环。循环恒启动：企业可各自配置 selection_provider 凭证（无凭证的
    // 任务在认领后被结算为 failed 并给出配置指引），平台级 APIFY_API_TOKEN
    // 仅作兜底，不再作为启动门槛。
    health.register("selection-start", interval)
    health.register("selection-harvest", 5000)
    health.register("selection-monitor", 30_000)
    health.register("selection-analysis", 5000)
    const selectionLoops: Promise<void>[] = []
    {
      const { runSelectionAnalysisLoop } = await import("@/server/services/selection-analysis")
      selectionLoops.push(runSelectionAnalysisLoop(() => running, sleep, health.poll))
    }
    {
      const { runSelectionLoops } = await import(
        "@/lib/queue/selection-processor"
      )
      selectionLoops.push(runSelectionLoops(() => running, interval, sleep, health.poll))
    }
    // 竞品监控调度（0106）：30s 认领到期监控 → 创建重抓/评论任务（复用上方
    // 启动/收割双循环执行与结算）
    {
      const { runSelectionMonitorLoop } = await import(
        "@/server/services/selection-monitor-service"
      )
      selectionLoops.push(runSelectionMonitorLoop(() => running, undefined, sleep, health.poll))
    }

    const { runVideoQueue } = await import("@/lib/queue/video-processor")
    const { processOpenTemuQueueOnce } = await import("@/server/services/open-platform/temu-write-worker")
    await Promise.all([
      runVideoQueue(() => running, interval, undefined, sleep, n => health.poll("video", n)),
      processQueueContinuous({ isRunning: () => running, wait: sleep, onPoll: n => health.poll("image", n) }),
      runLoop("chat", () => processChatQueueOnce(() => running)),
      runLoop("open-temu", () => processOpenTemuQueueOnce(undefined, true)),
      runLoop("workspace-agent", processWorkspaceAgentQueueOnce),
      workspaceAgentRecoveryLoop(),
      runLoop("mockup", async () => {
        const r = await syncMockupJobs()
        return [{ processed: r.finalized, failed: 0 }]
      }),
      statusLoop(),
      subscriptionLoop(),
      temuSyncLoop(),
      inventorySnapshotLoop(),
      ...selectionLoops,
    ])

    await health.stop()
    console.log("[worker] 已停止")
    process.exit(0)
  } catch (err) {
    // 启动阶段（动态 import / 循环外）异常：记录后退出，由容器/守护重启
    console.error("[worker] 启动失败:", err)
    process.exit(1)
  }
})()
