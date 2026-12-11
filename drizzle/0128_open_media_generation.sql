ALTER TABLE open_platform_connection
  ADD COLUMN generation_user_id uuid,
  ADD COLUMN generation_kinds text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT open_generation_binding CHECK (
    generation_kinds <@ ARRAY['image','video']::text[] AND
    (cardinality(generation_kinds) = 0 OR generation_user_id IS NOT NULL));
--> statement-breakpoint
CREATE FUNCTION keep_open_generation_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.generation_user_id IS NOT NULL AND NEW.generation_user_id IS DISTINCT FROM OLD.generation_user_id THEN
    RAISE EXCEPTION 'generation connection owner is immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER open_generation_owner BEFORE UPDATE OF generation_user_id ON open_platform_connection
  FOR EACH ROW EXECUTE FUNCTION keep_open_generation_owner();
--> statement-breakpoint
ALTER TABLE generation_task ADD COLUMN open_connection_id uuid, ADD COLUMN open_lease_token uuid,
  ADD COLUMN open_lease_until timestamptz, ADD COLUMN open_next_attempt_at timestamptz;
--> statement-breakpoint
CREATE INDEX open_image_due ON generation_task(open_next_attempt_at) WHERE open_connection_id IS NOT NULL AND status IN ('queued','processing');
--> statement-breakpoint
ALTER TABLE video_batch ADD COLUMN open_connection_id uuid;
--> statement-breakpoint
DROP INDEX video_batch_client_request;
--> statement-breakpoint
CREATE UNIQUE INDEX video_batch_client_request ON video_batch(enterprise_id,user_id,client_request_id) WHERE open_connection_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX video_batch_open_request ON video_batch(enterprise_id,open_connection_id,client_request_id) WHERE open_connection_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE open_generation_reference (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enterprise_id uuid NOT NULL REFERENCES enterprise(id) ON DELETE CASCADE, connection_id uuid,
  user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, content_type text NOT NULL, byte_size integer NOT NULL, object_url text NOT NULL, ready_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id, enterprise_id) REFERENCES open_platform_connection(id,enterprise_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE open_image_delivery (
  task_id uuid NOT NULL REFERENCES generation_task(id) ON DELETE CASCADE, image_index integer NOT NULL,
  state text NOT NULL DEFAULT 'waiting', upstream_id text, source_url text, result_url text,
  width integer, height integer, error text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(task_id, image_index)
);
