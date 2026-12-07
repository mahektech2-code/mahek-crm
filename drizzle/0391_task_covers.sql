-- COVERS (docs/agents/tasks.md): one person's tasks handed to others for a
-- span of days — leave, training, travel, anything — and handed back when it
-- ends. Additive: four new tables, nothing existing is changed.

CREATE TABLE IF NOT EXISTS task_covers (
  id text PRIMARY KEY,
  away_id text NOT NULL REFERENCES users(id),
  created_by_id text NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  reason_note text,
  note text,
  hrms_leave_id text REFERENCES hrms_leave_requests(id) ON DELETE SET NULL,
  starts_on date NOT NULL,
  ends_on date,
  main_cover_id text NOT NULL REFERENCES users(id),
  move_late boolean NOT NULL DEFAULT true,
  redirect_new boolean NOT NULL DEFAULT true,
  follow_auto boolean NOT NULL DEFAULT true,
  tell_manager boolean NOT NULL DEFAULT true,
  on_end text NOT NULL DEFAULT 'back',
  status text NOT NULL DEFAULT 'scheduled',
  started_at timestamptz,
  ended_at timestamptz,
  ended_by_id text REFERENCES users(id),
  end_note text,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_covers_reason CHECK (reason in ('leave','sick','training','travel','project','role_change','other')),
  CONSTRAINT task_covers_status CHECK (status in ('scheduled','active','ended','cancelled')),
  CONSTRAINT task_covers_on_end CHECK (on_end in ('back','keep','ask')),
  CONSTRAINT task_covers_dates CHECK (ends_on is null or ends_on >= starts_on),
  CONSTRAINT task_covers_not_self CHECK (away_id <> main_cover_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_covers_away_idx ON task_covers (away_id, status);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_covers_live_idx ON task_covers (status, starts_on) WHERE status in ('scheduled','active');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_covers_leave_idx ON task_covers (hrms_leave_id);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS task_cover_rules (
  id text PRIMARY KEY,
  cover_id text NOT NULL REFERENCES task_covers(id) ON DELETE CASCADE,
  position integer NOT NULL,
  kind text NOT NULL,
  value text NOT NULL,
  to_id text REFERENCES users(id),
  CONSTRAINT task_cover_rules_kind CHECK (kind in ('app','customer','routine','kind'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_cover_rules_cover_idx ON task_cover_rules (cover_id, position);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS task_cover_picks (
  cover_id text NOT NULL REFERENCES task_covers(id) ON DELETE CASCADE,
  ref_kind text NOT NULL,
  ref_id text NOT NULL,
  to_id text REFERENCES users(id),
  CONSTRAINT task_cover_picks_pk PRIMARY KEY (cover_id, ref_kind, ref_id),
  CONSTRAINT task_cover_picks_kind CHECK (ref_kind in ('task','routine'))
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS task_cover_moves (
  id text PRIMARY KEY,
  cover_id text NOT NULL REFERENCES task_covers(id) ON DELETE CASCADE,
  task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_id text NOT NULL REFERENCES users(id),
  to_id text NOT NULL REFERENCES users(id),
  why text NOT NULL,
  moved_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  outcome text,
  late_told_at timestamptz,
  CONSTRAINT task_cover_moves_why CHECK (why in ('main','rule','pick','new','routine','auto')),
  CONSTRAINT task_cover_moves_settled CHECK ((settled_at is null) = (outcome is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS task_cover_moves_live_key ON task_cover_moves (task_id) WHERE settled_at is null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_cover_moves_cover_idx ON task_cover_moves (cover_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_cover_moves_to_idx ON task_cover_moves (to_id) WHERE settled_at is null;
