ALTER TABLE selection_monitor ADD COLUMN schedule_mode varchar(16) NOT NULL DEFAULT 'interval';
ALTER TABLE selection_monitor ALTER COLUMN schedule_mode SET DEFAULT 'manual';
ALTER TABLE selection_monitor ADD COLUMN change_threshold integer NOT NULL DEFAULT 0;
ALTER TABLE selection_task ADD COLUMN actor_input jsonb;
ALTER TABLE selection_task ADD COLUMN actor_options jsonb;
ALTER TABLE selection_task ADD COLUMN adapter_version varchar(32) NOT NULL DEFAULT 'legacy-v1';
ALTER TABLE selection_task ADD COLUMN trigger varchar(16) NOT NULL DEFAULT 'manual';
UPDATE selection_task SET trigger = 'schedule' WHERE monitor_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE selection_object (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE,
 platform varchar(32) NOT NULL, canonical_url text NOT NULL, external_id text, title text, image_url text,
 country varchar(16), latest_result_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX so_identity ON selection_object(enterprise_id, platform, canonical_url);
CREATE TABLE selection_project (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES "user"(id), name varchar(100) NOT NULL, description text, archived boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX spj_ent ON selection_project(enterprise_id, archived);
CREATE TABLE selection_project_item (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES selection_project(id) ON DELETE CASCADE, object_id uuid NOT NULL REFERENCES selection_object(id),
 created_by uuid NOT NULL REFERENCES "user"(id), assignee_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
 stage varchar(16) NOT NULL DEFAULT 'research', priority varchar(16) NOT NULL DEFAULT 'medium', notes text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX spi_project_object ON selection_project_item(project_id, object_id);
CREATE INDEX spi_ent ON selection_project_item(enterprise_id, project_id);
CREATE TABLE selection_project_activity (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES selection_project(id) ON DELETE CASCADE, item_id uuid REFERENCES selection_project_item(id) ON DELETE SET NULL,
 user_id uuid NOT NULL REFERENCES "user"(id), kind varchar(16) NOT NULL, content text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX spa_project_time ON selection_project_activity(enterprise_id, project_id, created_at);
CREATE TABLE selection_analysis_job (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE,
 object_id uuid NOT NULL REFERENCES selection_object(id) ON DELETE CASCADE, user_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
 source_task_id uuid, status varchar(16) NOT NULL DEFAULT 'queued', scope jsonb NOT NULL, review_ids jsonb NOT NULL DEFAULT '[]',
 acquired_count integer NOT NULL DEFAULT 0, deduped_count integer NOT NULL DEFAULT 0, analyzed_count integer NOT NULL DEFAULT 0,
 report jsonb, error text, attempts integer NOT NULL DEFAULT 0, lease_token uuid,
 created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz
);
CREATE INDEX saj_queue ON selection_analysis_job(status, created_at);
CREATE INDEX saj_object ON selection_analysis_job(enterprise_id, object_id, created_at);
CREATE UNIQUE INDEX saj_source_task ON selection_analysis_job(source_task_id) WHERE source_task_id IS NOT NULL;
--> statement-breakpoint
-- Historical monitoring/review URLs were already canonicalized by their submission actions.
INSERT INTO selection_object(enterprise_id, platform, canonical_url, external_id, title, image_url, country)
 SELECT enterprise_id, platform, target_url, external_id, title, image_url, country FROM selection_monitor
 ON CONFLICT DO NOTHING;
INSERT INTO selection_object(enterprise_id, platform, canonical_url, title, country)
 SELECT DISTINCT ON (enterprise_id, platform, target_url) enterprise_id, platform, target_url, target_title, country
 FROM selection_review WHERE target_url IS NOT NULL AND target_url <> ''
 ORDER BY enterprise_id, platform, target_url, scraped_at DESC ON CONFLICT DO NOTHING;

--> statement-breakpoint
CREATE INDEX sr_object_sample ON selection_review(enterprise_id, platform, target_url, published_at);
