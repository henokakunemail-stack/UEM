-- Consent enforcement for attended remote sessions.
--
-- remote_sessions.consent records what the OPERATOR intended ('attended' means "the
-- person at the machine must agree"), but nothing ever recorded whether the machine
-- agreed. The state column only distinguishes requested/denied/active/ended, so an
-- 'attended' control session was accepted with no participation from the end user at
-- all: the console could open a keyboard and clipboard onto a live workstation while
-- the machine had no opportunity to say no.
--
-- These columns make the agreement a stored fact rather than a claim:
--   consented_at       when the machine itself reported acceptance
--   consent_token      the value the agent must present, proving the answer came from
--                       the target and not from a caller who guessed the session id
--
-- session_token already existed but was never read anywhere in the repo. It is
-- compared here, which is what makes it a credential instead of dead weight.

ALTER TABLE remote_sessions ADD COLUMN consented_at TEXT;

-- Nullable so existing rows migrate cleanly; the gate treats NULL as "not consented".
ALTER TABLE remote_sessions ADD COLUMN consent_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_rs_consent_token ON remote_sessions(consent_token)
  WHERE consent_token IS NOT NULL;

-- The agent lists sessions offered to it filtered by status; a consent lookup joins
-- on computer_id + token, so index the pair it actually filters on.
CREATE INDEX IF NOT EXISTS idx_rs_computer_token ON remote_sessions(computer_id, consent_token);