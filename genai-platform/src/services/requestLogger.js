import { trace } from '@opentelemetry/api';

/**
 * Express middleware that emits structured JSON logs correlated with the active OTel traceId.
 */
export function createRequestLogger(serviceName) {
  return (req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const activeSpan = trace.getActiveSpan();
      const traceId = activeSpan?.spanContext()?.traceId || 'none';
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          service: serviceName,
          level: 'info',
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Date.now() - start,
          traceId,
        })
      );
    });
    next();
  };
}
