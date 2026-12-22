-- TWO-FACTOR SIGN-IN ON THE WEB. See "Two-factor" in
-- docs/agents/auth-and-modules.md. The authenticator secret is sealed with the
-- vault's envelope encryption, so a database dump yields no codes; recovery
-- codes are scrypt hashes; a challenge keeps only the hash of its token.
CREATE TABLE "two_factor_secrets" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"ciphertext" text NOT NULL,
	"wrapped_dek" text NOT NULL,
	"kek_version" integer NOT NULL,
	"enabled_at" timestamp with time zone,
	"last_step" bigint,
	"last_used_at" timestamp with time zone,
	"tries" integer DEFAULT 0 NOT NULL,
	"tries_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "two_factor_secrets_live_key" ON "two_factor_secrets" ("user_id") WHERE "enabled_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "two_factor_secrets_pending_key" ON "two_factor_secrets" ("user_id") WHERE "enabled_at" is null;--> statement-breakpoint
CREATE TABLE "two_factor_recovery_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"code_hash" text NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "two_factor_recovery_codes_user_idx" ON "two_factor_recovery_codes" ("user_id");--> statement-breakpoint
CREATE TABLE "two_factor_challenges" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"token_hash" text NOT NULL,
	"remember" boolean NOT NULL,
	"method" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "two_factor_challenges_token_key" ON "two_factor_challenges" ("token_hash");--> statement-breakpoint
CREATE INDEX "two_factor_challenges_user_idx" ON "two_factor_challenges" ("user_id");
