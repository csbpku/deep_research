import type { NextRequest } from 'next/server';
import { ERROR_CODES } from '@deep-research/shared/errors';
import { SUMMARY_STATUS } from '@deep-research/shared/states';
import { apiHandler } from '@/lib/api-handler';
import { getCurrentUser } from '@/lib/auth/session';
import { toApiErrorResponse } from '@/lib/errors';
import { cacheableJson } from '@/lib/http/cache-policy';
import { withRequestId } from '@/lib/log';
import { loadRadarList, parseRadarListQuery } from '@/lib/radar/list';

export const GET = apiHandler<[NextRequest]>(async req => {
  const requestId = withRequestId(req.headers);
  const parsed = parseRadarListQuery(new URL(req.url).searchParams);
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '查询参数错误',
      requestId,
      details: parsed.error.flatten(),
    });
  }
  const user = await getCurrentUser();
  const { status } = parsed.data;
  if ((status === SUMMARY_STATUS.REJECTED || status === SUMMARY_STATUS.ARCHIVED) && user?.role !== 'admin') {
    return toApiErrorResponse({
      code: ERROR_CODES.PERMISSION_DENIED,
      message: '该状态仅用于 Admin 内容治理',
      requestId,
    });
  }
  return cacheableJson(req, await loadRadarList(parsed.data, user), {
    authenticated: Boolean(user),
    varyCookie: true,
  });
});
