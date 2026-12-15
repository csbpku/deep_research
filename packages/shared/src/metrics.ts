export const PRODUCT_EVENT_NAME = {
  DETAIL_READ_COMPLETED: 'detail_read_completed',
  COMMENT_CREATED: 'comment_created',
  SHARE_SUBMITTED: 'share_submitted',
  AI_RESEARCH_SUBMITTED: 'ai_research_submitted',
  RESEARCH_PUBLISHED: 'research_published',
} as const;

export type ProductEventName =
  (typeof PRODUCT_EVENT_NAME)[keyof typeof PRODUCT_EVENT_NAME];
