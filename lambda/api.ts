// API Gateway HTTP API (payload v2) → the same core as the local server, backed by DynamoDB.
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { createCore, type Core, type CoreResponse } from '../server/src/core.js';
import { jsonLog, wireFromEnv } from '../server/src/env.js';

let core: Core | null = null;
function getCore(): Core {
  if (!core) {
    const w = wireFromEnv();
    if (w.config.mode !== 'aws') throw new Error('lambda requires AWS_REGION and DHUNDH_TABLE');
    core = createCore({ ...w, log: jsonLog });
  }
  return core;
}

export function toLambdaResult(out: CoreResponse): APIGatewayProxyStructuredResultV2 {
  if (typeof out.body === 'string') return { statusCode: out.status, headers: out.headers, body: out.body };
  return { statusCode: out.status, headers: out.headers, body: Buffer.from(out.body).toString('base64'), isBase64Encoded: true };
}

/**
 * Behind CloudFront, API Gateway's sourceIp is an edge server. CloudFront forwards the viewer as
 * `CloudFront-Viewer-Address: ip:port` (enabled in the template's origin request policy). Used only to
 * key the describe/speak rate limiter; the stage throttle is the global backstop.
 */
export function clientIp(event: APIGatewayProxyEventV2): string {
  const viewer = event.headers?.['cloudfront-viewer-address'];
  if (viewer) return viewer.replace(/:\d+$/, '');
  return event.requestContext.http.sourceIp;
}

export function createApiHandler(getCoreFn: () => Core) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const body = event.body == null ? null : event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    if (event.requestContext.http.path === '/api/events') {
      return { statusCode: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'SSE is local-only; poll /api/fog' } }) };
    }
    const out = await getCoreFn().handle({
      method: event.requestContext.http.method,
      path: event.requestContext.http.path,
      query: new URLSearchParams(event.rawQueryString ?? ''),
      body,
      sourceIp: clientIp(event),
    });
    return toLambdaResult(out);
  };
}

export const handler = createApiHandler(getCore);
