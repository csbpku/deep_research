-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY admin_actions_action_idx ON admin_actions (action);
