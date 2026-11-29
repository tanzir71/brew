import type { Hono } from 'hono';
import type { ApiServices } from '../ports.js';
import { AIError } from '../../../core/src/types/ai.js';
import { documented, errors, response, jsonBody } from '../openapi.js';
import { object, bool, str } from '../openapi-schemas.js';
import { isJsonContentType, json } from '../http.js';

export function registerAIRoutes(app: Hono, services: Pick<ApiServices, 'ai' | 'outputBaseUrl'>) {
  app.post(
    '/api/ai/test',
    documented('Instance', 'Test the explicitly enabled model connection', {
      description:
        'Owner-only and same-origin. Sends a fixed connection-check sentence, never library articles. No automatic retries or saved conversation.',
      requestBody: jsonBody(object({}, [])),
      responses: {
        200: response(object({ ok: bool, provider: str, model: str })),
        ...errors(400, 403, 503),
      },
    }),
    async (c) => {
      c.header('Cache-Control', 'private, no-store');
      c.header('X-Robots-Tag', 'noindex, nofollow');
      const origin = c.req.header('origin');
      const publicOrigin = services.outputBaseUrl
        ? new URL(services.outputBaseUrl).origin
        : undefined;
      if (
        !origin ||
        (origin !== new URL(c.req.url).origin && origin !== publicOrigin) ||
        c.req.header('sec-fetch-site') === 'cross-site'
      )
        return json(c, { error: 'Test the model from Where Brew runs on this instance.' }, 403);
      if (!isJsonContentType(c.req.header('content-type')))
        return json(c, { error: 'Use a JSON request.' }, 400);
      try {
        const status = (await services.ai?.readStatus?.()) ?? services.ai?.status;
        if (!services.ai || !status?.configured)
          return json(c, { error: 'Briefs are off or the model needs setup.' }, 503);
        const result = await services.ai.port.generate({
          instructions: 'Return only the sentence: Brew model ready.',
          input: 'Check this model connection. No articles are included.',
          maxTokens: 32,
          signal: c.req.raw.signal,
        });
        return json(c, { ok: true, provider: result.provider, model: result.model });
      } catch (error) {
        return json(
          c,
          {
            error:
              error instanceof AIError
                ? error.message
                : 'The model connection could not be checked.',
          },
          503,
        );
      }
    },
  );
}
