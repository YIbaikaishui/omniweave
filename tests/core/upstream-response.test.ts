import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  LlmUpstreamResponseError,
  UPSTREAM_BODY_PREVIEW_LIMIT,
  ProviderError,
  bodySnippet,
  describeUpstreamResponse,
  isUpstreamResponseError,
  readUpstreamJson,
  upstreamShapeError,
  type UpstreamResponseSnapshot,
} from '../../src/index';
import { createMockFetch } from '../../src/testing/index';

const baseSnapshot: UpstreamResponseSnapshot = {
  status: 200,
  contentType: 'application/json',
  bodyPreview: '{}',
  redirected: false,
  bodySkipped: false,
};

describe('upstream response diagnostics', () => {
  it('bodySnippet collapses whitespace and truncates with an ellipsis', () => {
    expect(bodySnippet('  hello \n\n world  ')).toBe('hello world');
    expect(UPSTREAM_BODY_PREVIEW_LIMIT).toBe(80);
    const long = 'x'.repeat(100);
    expect(bodySnippet(long)).toBe(`${'x'.repeat(80)}…`);
    expect(bodySnippet('abcdef', 3)).toBe('abc…');
  });

  it('describes a missing snapshot with optional provider context', () => {
    expect(describeUpstreamResponse(null)).toContain('no upstream response was captured');
    expect(
      describeUpstreamResponse(null, 'expected DashScope JSON', {
        providerName: 'wanx',
        providerModel: 'wan2.6-t2v',
      }),
    ).toContain('provider=wanx, model=wan2.6-t2v');
  });

  it('describes real snapshots with status, content type, URL, provider and body preview', () => {
    const message = describeUpstreamResponse(
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        bodyPreview: '<!doctype html><html>gateway</html>',
        finalUrl: 'https://upstream.example/',
        redirected: false,
        bodySkipped: false,
      },
      'expected JSON',
      { providerName: 'llms-best', providerModel: 'gpt-image-2' },
    );
    expect(message).toContain('got HTML');
    expect(message).toContain('HTTP 200');
    expect(message).toContain('content-type=text/html; charset=utf-8');
    expect(message).toContain('URL=https://upstream.example/');
    expect(message).toContain('provider=llms-best model=gpt-image-2');
    expect(message).toContain('first 80 bytes=<!doctype html>');
  });

  it('describes empty bodies, JSON null, JSON shapes, text, SSE and redirects', () => {
    const empty = describeUpstreamResponse({ ...baseSnapshot, bodyPreview: '', contentType: '' });
    expect(empty).toContain('got an empty body');
    expect(empty).toContain('content-type=(missing)');
    expect(empty).toContain('first 80 bytes=(empty)');

    const nullBody = describeUpstreamResponse({ ...baseSnapshot, bodyPreview: 'null' });
    expect(nullBody).toContain('JSON null (not an object)');

    const shape = describeUpstreamResponse(
      { ...baseSnapshot, bodyPreview: '{"a":1}' },
      'expected JSON',
      { providerName: 'wanx' },
      'missing task_id',
    );
    expect(shape).toContain('JSON (missing task_id)');
    expect(shape).toContain('provider=wanx model=-');

    const text = describeUpstreamResponse({ ...baseSnapshot, bodyPreview: 'Bad Gateway' });
    expect(text).toContain('got non-JSON text');

    const sse = describeUpstreamResponse({
      ...baseSnapshot,
      contentType: 'text/event-stream',
      bodyPreview: '',
      bodySkipped: true,
    });
    expect(sse).toContain('SSE stream');

    const redirect = describeUpstreamResponse({
      ...baseSnapshot,
      redirected: true,
      redirectFirstStatus: 301,
      finalUrl: 'https://final.example/',
    });
    expect(redirect).toContain('HTTP 301 (redirected to https://final.example/, final HTTP 200)');

    const autoRedirect = describeUpstreamResponse({
      ...baseSnapshot,
      redirected: true,
      bodyPreview: '<html>',
    });
    expect(autoRedirect).toContain('request was redirected');

    const noContext = describeUpstreamResponse(baseSnapshot);
    expect(noContext).not.toContain('provider=');
  });

  it('LlmUpstreamResponseError carries code, recoverability, snapshot details and context', () => {
    const error = new LlmUpstreamResponseError('boom', baseSnapshot, {
      providerName: 'wanx',
      providerModel: 'm',
    });
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.name).toBe('LlmUpstreamResponseError');
    expect(error.code).toBe(ErrorCode.UPSTREAM_RESPONSE_INVALID);
    expect(error.recoverability).toBe('terminal');
    expect(error.status).toBe(200);
    expect(error.contentType).toBe('application/json');
    expect(error.bodyPreview).toBe('{}');
    expect(error.context).toEqual({ providerName: 'wanx', providerModel: 'm' });
    expect(error.toInfo().details).toMatchObject({ status: 200, contentType: 'application/json' });
    expect(new LlmUpstreamResponseError('empty').status).toBeUndefined();
  });

  it('readUpstreamJson parses objects and upstreamShapeError reuses the retained snapshot', async () => {
    const mock = createMockFetch([
      { body: { output: { task_id: 'abc' } }, contentType: 'application/json' },
    ]);
    const response = await mock('https://upstream.example/tasks');
    const payload = await readUpstreamJson<{ output: { task_id: string } }>(response, {
      providerName: 'wanx',
      expectation: 'DashScope JSON',
    });
    expect(payload.output.task_id).toBe('abc');

    const shapeError = upstreamShapeError(
      payload,
      'task response',
      { providerName: 'wanx' },
      'missing x',
    );
    expect(shapeError).toBeInstanceOf(LlmUpstreamResponseError);
    expect(shapeError.message).toContain('HTTP 200');
    expect(shapeError.message).toContain('first 80 bytes=');
    expect(shapeError.message).toContain('missing x');
    expect(shapeError.status).toBe(200);

    const orphan = upstreamShapeError({ unrelated: true }, 'expected', { providerName: 'x' });
    expect(orphan.message).toContain('no upstream response was captured');
    expect(orphan.status).toBeUndefined();
    expect(upstreamShapeError(null, 'expected', {}).message).toContain('no upstream response');
  });

  it('readUpstreamJson rejects HTML, empty, invalid JSON and primitive payloads with snapshots', async () => {
    for (const [body, contentType] of [
      ['<html>oops</html>', 'text/html'],
      ['', 'application/json'],
      ['{broken', 'application/json'],
      ['true', 'application/json'],
    ] as const) {
      const response = new Response(body, {
        status: 200,
        headers: { 'content-type': contentType },
      });
      const error = await readUpstreamJson(response, { providerName: 'demo' }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(LlmUpstreamResponseError);
      const readable = error as LlmUpstreamResponseError;
      expect(readable.message).toContain('provider=demo');
      expect(readable.message).toContain('HTTP 200');
      expect(readable.contentType).toBe(contentType);
    }
  });

  it('isUpstreamResponseError also recognizes a foreign copy by code and shape', () => {
    const foreign = Object.assign(new Error('upstream copy'), {
      name: 'LlmUpstreamResponseError',
      code: ErrorCode.UPSTREAM_RESPONSE_INVALID,
      recoverability: 'terminal',
    });
    expect(isUpstreamResponseError(foreign)).toBe(true);
    const otherCode = Object.assign(new Error('x'), {
      name: 'ProviderError',
      code: ErrorCode.TIMEOUT,
      recoverability: 'recoverable',
    });
    expect(isUpstreamResponseError(otherCode)).toBe(false);
  });

  it('isUpstreamResponseError narrows only LlmUpstreamResponseError values', () => {
    expect(isUpstreamResponseError(new LlmUpstreamResponseError('x'))).toBe(true);
    expect(isUpstreamResponseError(new ProviderError(ErrorCode.TIMEOUT, 'x'))).toBe(false);
    expect(isUpstreamResponseError(new Error('x'))).toBe(false);
  });
});
