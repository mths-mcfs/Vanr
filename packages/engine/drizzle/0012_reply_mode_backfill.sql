-- The yes/no `auto_answer` becomes the three-way `reply_mode` (mention only, auto, silent). An agent that
-- answered without a mention keeps doing so: in a channel it was set to, and in its DMs, where it was written true.
UPDATE "channel_memberships" SET "reply_mode" = 'auto' WHERE "member_type" = 'agent' AND "auto_answer" = true;
