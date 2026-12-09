-- Exclude concurrent ledger writers only for this one-time bootstrap.
-- Source events and their original timestamps are not changed or deleted.
SET lock_timeout='5s';
LOCK TABLE llm_token_budget_events IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO llm_budget_counters(id) VALUES('platform_daily') ON CONFLICT(id) DO NOTHING;
SELECT llm_budget_initialize('platform_daily');
RESET lock_timeout;
