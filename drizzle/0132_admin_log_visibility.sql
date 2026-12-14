-- 管理端隐藏日志与用户删除作品各自独立，历史任务默认仍可见。
ALTER TABLE "generation_task" ADD COLUMN "admin_log_hidden_at" timestamptz;
