'use client';
export const AI_JOB_CHANGE = 'deep-research:ai-jobs-changed';
export function notifyAiJobsChanged() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(AI_JOB_CHANGE));
  try { localStorage.setItem(AI_JOB_CHANGE, String(Date.now())); } catch { /* private browser */ }
}
