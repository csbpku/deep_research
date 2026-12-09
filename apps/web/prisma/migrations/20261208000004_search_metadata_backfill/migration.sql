-- Metadata only: existing research text and publication evidence are untouched.
UPDATE search_docs sd SET "searchJudgement"=r.judgement,
 "searchJudgementReviewAt"=r."judgementReviewAt"
FROM researches r WHERE sd."refId"=r.id AND sd.type::text='knowledge';
