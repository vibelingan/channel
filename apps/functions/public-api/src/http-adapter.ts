import { ArticleIntentSchema } from '@vibelingan-channel/articles';
import type {
  ArticleMediaTimings,
  ArticleRenderTimings,
  PublicArticles,
} from '@vibelingan-channel/articles/public-read';
import {
  type ApiResult,
  err,
  isProductFamily,
  isProductSubcategoryIds,
  ok,
} from '@vibelingan-channel/shared';
import { releaseInfo } from '@vibelingan-channel/shared/release';
import { getProductDetail } from './catalog-detail.ts';
import { handleQuoteEvent } from './catalog-quote-http.ts';
import { getPublicCatalogTaxonomy } from './catalog-taxonomy.ts';
import {
  type BinaryResult,
  type CatalogImageTimings,
  type CatalogListTimings,
  type CatalogQuery,
  type PublicApiConfig,
  getCatalogImage,
  getCatalogItem,
  getCatalogItemBySlug,
  listCatalog,
  parseCatalogName,
  resolveCatalogViewer,
} from './handler.ts';
import { type WebVitalsConfig, handleWebVitals } from './web-vitals.ts';

export interface PublicHttpConfig extends PublicApiConfig {
  webVitals?: WebVitalsConfig;
  articles?: PublicArticles;
  salesCapture?: import('@vibelingan-channel/db/sales-inquiry-submission').SalesCaptureScope;
  salesAfterSave?: (kind: 'oem' | 'product', id: string) => Promise<void>;
  corsAllowedOrigins?: readonly string[];
  // `enableCatalogDetail` lives on PublicApiConfig: the catalog projection uses it too.
  /** Explicit cloud rollout gate; no email, checkout or OEM side effects. */
  enableInquiries?: boolean;
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

/** Only fixed numeric stages of a successful public read belong in the response. */
function fixedTimingHeaders<T extends object>(
  timings: T | undefined,
  fields: Readonly<Record<string, keyof T>>,
): Record<string, string> {
  if (!timings) return {};
  const entries = Object.entries(fields).flatMap(([name, field]) => {
    const value = timings[field];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 120_000
      ? [`${name};dur=${value.toFixed(1)}`]
      : [];
  });
  return entries.length ? { 'Server-Timing': entries.join(', ') } : {};
}

function articleMediaTimingHeaders(timings?: ArticleMediaTimings): Record<string, string> {
  return fixedTimingHeaders(timings, {
    'am-ref1': 'referenceBeforeMs',
    'am-storage': 'storageMs',
    'am-url': 'lookupMs',
    'am-download': 'downloadMs',
    'am-check': 'validationMs',
    'am-ref2': 'referenceAfterMs',
    'am-total': 'totalMs',
  });
}

function catalogImageTimingHeaders(timings?: CatalogImageTimings): Record<string, string> {
  return fixedTimingHeaders(timings, {
    'ci-record': 'recordMs',
    'ci-reference': 'referenceMs',
    'ci-storage': 'storageMs',
    'ci-url': 'lookupMs',
    'ci-download': 'downloadMs',
    'ci-check': 'validationMs',
    'ci-total': 'totalMs',
  });
}

function catalogListTimingHeaders(timings?: CatalogListTimings): Record<string, string> {
  return fixedTimingHeaders(timings, {
    'cl-list': 'listMs',
    'cl-variants': 'variantsMs',
    'cl-availability': 'availabilityMs',
    'cl-images': 'imagesMs',
    'cl-total': 'totalMs',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasKey(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function headerValue(headers: unknown, name: string): string {
  if (!isRecord(headers)) return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') return value;
  }
  return '';
}

function requestMethod(event: Record<string, unknown>): string {
  const direct = event.httpMethod ?? event.method;
  if (typeof direct === 'string') return direct.toUpperCase();
  const context = event.requestContext;
  if (isRecord(context) && typeof context.httpMethod === 'string') {
    return context.httpMethod.toUpperCase();
  }
  return 'GET';
}

function requestPath(event: Record<string, unknown>): string {
  const direct = event.path ?? event.rawPath;
  if (typeof direct === 'string' && direct) return direct;
  const context = event.requestContext;
  if (isRecord(context)) {
    if (typeof context.path === 'string' && context.path) return context.path;
    const http = context.http;
    if (isRecord(http) && typeof http.path === 'string' && http.path) return http.path;
  }
  return '/';
}

function requestOrigin(event: Record<string, unknown>): string {
  return headerValue(event.headers, 'origin');
}

function isHttpEnvelope(event: unknown): event is Record<string, unknown> {
  if (!isRecord(event)) return false;
  return (
    hasKey(event, 'path') ||
    hasKey(event, 'rawPath') ||
    hasKey(event, 'headers') ||
    hasKey(event, 'httpMethod') ||
    hasKey(event, 'method') ||
    hasKey(event, 'queryStringParameters') ||
    hasKey(event, 'requestContext')
  );
}

function corsOrigin(event: Record<string, unknown>, config: PublicHttpConfig): string {
  const origins = config.corsAllowedOrigins ?? [];
  if (origins.length === 0) return '*';
  const origin = requestOrigin(event);
  if (origin && origins.includes(origin)) return origin;
  return origins[0] ?? '*';
}

function responseHeaders(
  event: Record<string, unknown>,
  config: PublicHttpConfig,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Origin': corsOrigin(event, config),
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    ...extra,
  };
}

function statusFor(result: ApiResult<unknown>): number {
  if (result.ok) return 200;
  switch (result.error.code) {
    case 'BAD_REQUEST':
    case 'VALIDATION_ERROR':
      return 400;
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
    case 'UNKNOWN_COLLECTION':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'RATE_LIMITED':
      return 429;
    case 'BUSY':
      return 409;
    case 'INTERNAL_ERROR':
      return 500;
    default: {
      const _exhaustive: never = result.error.code;
      throw new Error(`Unhandled error code: ${_exhaustive}`);
    }
  }
}

function jsonResponse(
  event: Record<string, unknown>,
  config: PublicHttpConfig,
  result: ApiResult<unknown>,
  statusCode = statusFor(result),
  extraHeaders: Record<string, string> = {},
): HttpResponse {
  return {
    statusCode,
    headers: responseHeaders(event, config, {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    }),
    body: JSON.stringify(result),
    isBase64Encoded: false,
  };
}

/**
 * Cache directives for the role-VARYING catalog routes. The same URL now returns
 * different bodies depending on the session token, so a shared cache MUST key on
 * `Authorization`. `Cache-Control: private, no-cache` goes further and forbids
 * shared caches from storing ANY catalog variant — anonymous included — as a
 * second lock against Vary-ignoring CDNs. Deliberate trade-off: no CDN caching
 * of the catalog until an anonymous-only split is worth the added risk surface.
 */
const CATALOG_CACHE_HEADERS: Record<string, string> = {
  Vary: 'Origin, Authorization',
  'Cache-Control': 'private, no-cache',
};

function binaryResponse(
  event: Record<string, unknown>,
  config: PublicHttpConfig,
  result: BinaryResult,
): HttpResponse {
  return {
    statusCode: 200,
    headers: responseHeaders(event, config, {
      ...result.headers,
      ...catalogImageTimingHeaders(result.timings),
    }),
    body: result.body,
    isBase64Encoded: true,
  };
}

function optionsResponse(event: Record<string, unknown>, config: PublicHttpConfig): HttpResponse {
  return {
    statusCode: 204,
    headers: responseHeaders(event, config),
    body: '',
    isBase64Encoded: false,
  };
}

function firstQueryValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((v): v is string => typeof v === 'string');
    return first ?? '';
  }
  return '';
}

function queryParams(event: Record<string, unknown>, url: URL): URLSearchParams {
  const params = new URLSearchParams(url.searchParams);
  if (isRecord(event.queryStringParameters)) {
    for (const [key, value] of Object.entries(event.queryStringParameters)) {
      const text = firstQueryValue(value);
      if (text) params.set(key, text);
    }
  }
  const raw = new URLSearchParams(
    typeof event.rawQueryString === 'string' ? event.rawQueryString : '',
  );
  for (const key of [
    'family',
    'productFamily',
    'subcategoryIds',
    'category',
    'w',
    'media',
    'intent',
    'after',
  ]) {
    const sources = [url.searchParams.getAll(key), raw.getAll(key)];
    for (const source of [event.queryStringParameters, event.multiValueQueryStringParameters]) {
      if (!isRecord(source) || !hasKey(source, key)) continue;
      const value = source[key];
      const values = Array.isArray(value) && value.length > 0 ? value : [value];
      sources.push(values.map((entry) => (typeof entry === 'string' ? entry : '')));
    }
    const values: string[] = [];
    for (const source of sources) {
      if (source.length === 1 && values.includes(source[0] ?? '')) continue;
      values.push(...source);
    }
    params.delete(key);
    for (const value of values) params.append(key, value);
  }
  return params;
}

function parsePositiveInt(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseCatalogQuery(params: URLSearchParams): CatalogQuery | ApiResult<never> {
  if (
    ['productFamily', 'subcategoryIds', 'category'].some((key) => params.getAll(key).length > 1)
  ) {
    return err('VALIDATION_ERROR', 'Repeated catalog query parameter.');
  }
  const productFamily = params.get('productFamily')?.trim();
  if (productFamily && !isProductFamily(productFamily)) {
    return err('VALIDATION_ERROR', 'Unknown product family.');
  }
  const parsedProductFamily =
    productFamily && isProductFamily(productFamily) ? productFamily : undefined;
  let subcategoryIds: string[] | undefined;
  if (params.has('subcategoryIds')) {
    subcategoryIds = (params.get('subcategoryIds') ?? '').split(',');
    if (
      !isProductFamily(params.get('productFamily')) ||
      params.has('category') ||
      !isProductSubcategoryIds(subcategoryIds) ||
      subcategoryIds.length === 0
    ) {
      return err('VALIDATION_ERROR', 'Invalid product subcategory selection.');
    }
  }
  const category = params.get('category')?.trim();
  const categories = category
    ? category
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
    : [];
  return {
    ...(parsedProductFamily ? { productFamily: parsedProductFamily } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(subcategoryIds ? { subcategoryIds } : {}),
    search: params.get('search') ?? '',
    page: parsePositiveInt(params.get('page') ?? '', 1),
    pageSize: parsePositiveInt(params.get('pageSize') ?? '', 24),
  };
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pathHasUnsafeEncodedSegment(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  return pathname.split('/').some((segment) => {
    const decoded = decodeSegment(segment);
    return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
  });
}

function apiSegments(path: string): string[] {
  const segments = path.split('/').filter(Boolean);
  return segments[0] === 'api' ? segments.slice(1) : segments;
}

async function routeGet(
  event: Record<string, unknown>,
  initialConfig: PublicHttpConfig,
): Promise<HttpResponse> {
  let config = initialConfig;
  const rawPath = requestPath(event);
  const originalRawPath = typeof event.rawPath === 'string' ? event.rawPath : rawPath;
  if (pathHasUnsafeEncodedSegment(originalRawPath)) {
    return jsonResponse(event, config, err('NOT_FOUND', 'Route not found'));
  }
  const url = new URL(rawPath, 'https://channel.local');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const params = queryParams(event, url);
  const segments = apiSegments(path);

  if (segments[0] === 'articles') {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (!config.articles)
      return jsonResponse(event, config, err('NOT_FOUND', 'Route not found'), 404, headers);
    try {
      if (segments.length === 1) {
        const after = params.get('after') ?? undefined;
        if (
          params.getAll('after').length > 1 ||
          (after !== undefined && !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(after))
        )
          return jsonResponse(
            event,
            config,
            err('VALIDATION_ERROR', 'Invalid article cursor'),
            400,
            headers,
          );
        const intents = params.getAll('intent');
        const intent = ArticleIntentSchema.optional().safeParse(intents[0]);
        if (intents.length > 1 || !intent.success)
          return jsonResponse(
            event,
            config,
            err('VALIDATION_ERROR', 'Invalid article intent'),
            400,
            headers,
          );
        return jsonResponse(
          event,
          config,
          ok(await config.articles.list(after, intent.data)),
          200,
          headers,
        );
      }
      if (segments.length === 3 && segments[1] === 'slug') {
        const views = params.getAll('view');
        const responsive = params.getAll('responsive');
        if (
          views.length > 1 ||
          (views.length === 1 && views[0] !== 'render-web-v1') ||
          (responsive.length > 0 &&
            (views.length !== 1 || responsive.length !== 1 || responsive[0] !== '1'))
        )
          return jsonResponse(
            event,
            config,
            err('VALIDATION_ERROR', 'Invalid article view'),
            400,
            headers,
          );
        const slug = decodeSegment(segments[2] ?? '');
        let timings: ArticleRenderTimings | undefined;
        const article = views.length
          ? await config.articles.getRender(
              slug,
              (measured) => {
                timings = measured;
              },
              responsive.length === 1,
            )
          : await config.articles.get(slug);
        return jsonResponse(
          event,
          config,
          article ? ok(article) : err('NOT_FOUND', 'Article not found'),
          article ? 200 : 404,
          article
            ? {
                ...headers,
                ...fixedTimingHeaders<ArticleRenderTimings>(timings, {
                  'ar-url': 'slugMs',
                  'ar-publication': 'publicationMs',
                  'ar-pub-read': 'publicationReadMs',
                  'ar-pub-check': 'publicationValidationMs',
                  'ar-web-media': 'webMediaMs',
                  'ar-total': 'totalMs',
                }),
              }
            : headers,
        );
      }
      if (segments.length === 4 && segments[1] === 'media') {
        const media = await config.articles.media(segments[2] ?? '', segments[3] ?? '', {
          measure: true,
        });
        return media
          ? binaryResponse(event, config, {
              ok: true,
              isBase64Encoded: true,
              body: media.body,
              headers: {
                ...headers,
                'Content-Type': media.mimeType,
                ...articleMediaTimingHeaders(media.timings),
              },
            })
          : jsonResponse(event, config, err('NOT_FOUND', 'Image not found'), 404, headers);
      }
      return jsonResponse(event, config, err('NOT_FOUND', 'Route not found'), 404, headers);
    } catch {
      return jsonResponse(
        event,
        config,
        err('INTERNAL_ERROR', 'Article service is unavailable'),
        503,
        { ...headers, 'Retry-After': '30' },
      );
    }
  }

  if (segments.length === 1 && segments[0] === 'health') {
    return jsonResponse(
      event,
      config,
      ok({
        ...releaseInfo('public-api'),
        articlePublicReadEnabled: config.articles !== undefined,
        catalogSeoPageReadiness: config.catalogPages !== undefined,
      }),
    );
  }

  if (segments.length === 1 && segments[0] === 'catalog-taxonomy') {
    return jsonResponse(event, config, await getPublicCatalogTaxonomy(params));
  }

  const collection = segments[0] ? parseCatalogName(segments[0]) : null;
  if (collection === 'products') {
    if (
      params.getAll('media').length > 1 ||
      (params.has('media') && params.get('media') !== 'responsive-v1')
    )
      return jsonResponse(
        event,
        config,
        err('VALIDATION_ERROR', 'Invalid image presentation mode'),
      );
    config = { ...config, imagePresentation: params.get('media') === 'responsive-v1' };
  }
  if (
    segments[0] === 'products' &&
    segments[1] !== 'slug' &&
    segments[2] === 'detail' &&
    segments.length === 3 &&
    config.enableCatalogDetail === true
  ) {
    if (
      params.getAll('view').length > 1 ||
      (params.has('view') &&
        !['structured', 'sections', 'sections-media'].includes(params.get('view') ?? ''))
    ) {
      return jsonResponse(event, config, err('VALIDATION_ERROR', 'Invalid detail view.'));
    }
    if (
      params.getAll('pagination').length > 1 ||
      (params.has('pagination') && params.get('pagination') !== 'byte-budget-v1')
    )
      return jsonResponse(event, config, err('VALIDATION_ERROR', 'Invalid detail pagination.'));
    const integer = (name: string, fallback: number) => {
      const value = params.get(name);
      return value === null ? fallback : /^\d+$/.test(value) ? Number(value) : Number.NaN;
    };
    return jsonResponse(
      event,
      config,
      await getProductDetail(
        decodeSegment(segments[1] ?? ''),
        integer('page', 1),
        integer('pageSize', 50),
        params.get('revision') ?? undefined,
        params.has('view'),
        ['sections', 'sections-media'].includes(params.get('view') ?? ''),
        params.get('view') === 'sections-media',
        params.get('pagination') === 'byte-budget-v1',
        config.imagePresentation === true,
      ),
      undefined,
      { ...CATALOG_CACHE_HEADERS, 'Cache-Control': 'no-store' },
    );
  }
  if (collection && segments.length === 1) {
    const query = parseCatalogQuery(params);
    if ('ok' in query) return jsonResponse(event, config, query);
    const viewer = await resolveCatalogViewer(headerValue(event.headers, 'authorization'), config);
    const timings: CatalogListTimings | undefined = collection === 'products' ? {} : undefined;
    const result = await listCatalog(collection, query, config, viewer, timings);
    return jsonResponse(event, config, result, undefined, {
      ...CATALOG_CACHE_HEADERS,
      ...catalogListTimingHeaders(result.ok ? timings : undefined),
    });
  }

  if (segments[0] === 'products' && segments[1] === 'slug' && segments.length === 3) {
    const viewer = await resolveCatalogViewer(headerValue(event.headers, 'authorization'), config);
    return jsonResponse(
      event,
      config,
      await getCatalogItemBySlug(decodeSegment(segments[2] ?? ''), config, viewer),
      undefined,
      CATALOG_CACHE_HEADERS,
    );
  }

  if (collection && segments.length === 2) {
    const viewer = await resolveCatalogViewer(headerValue(event.headers, 'authorization'), config);
    return jsonResponse(
      event,
      config,
      await getCatalogItem(collection, decodeSegment(segments[1] ?? ''), config, viewer),
      undefined,
      CATALOG_CACHE_HEADERS,
    );
  }

  if (segments[0] === 'images' && segments.length === 2) {
    const widths = params.getAll('w');
    if (
      widths.length > 1 ||
      (widths.length === 1 && !['160', '640', '1280'].includes(widths[0] ?? ''))
    )
      return jsonResponse(
        event,
        config,
        err('VALIDATION_ERROR', 'Unsupported or repeated image width'),
      );
    const width = widths.length === 0 ? undefined : (Number(widths[0]) as 160 | 640 | 1280);
    const result = await getCatalogImage(decodeSegment(segments[1] ?? ''), width, {
      measure: true,
    });
    return result.ok && 'isBase64Encoded' in result
      ? binaryResponse(event, config, result)
      : !result.ok && result.error.code === 'INTERNAL_ERROR'
        ? jsonResponse(event, config, result, 503, { 'Retry-After': '30' })
        : jsonResponse(event, config, result);
  }

  return jsonResponse(event, config, err('NOT_FOUND', 'Route not found'));
}

export function parseAllowedOrigins(value: string): string[] {
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export async function handlePublicApiEvent(
  event: unknown,
  config: PublicHttpConfig,
): Promise<HttpResponse> {
  const envelope = isHttpEnvelope(event) ? event : { path: '/api/health', httpMethod: 'GET' };
  const method = requestMethod(envelope);
  const path = new URL(requestPath(envelope), 'https://public-api.invalid').pathname;
  if (/^\/(?:api\/)?web-vitals\/?$/.test(path))
    return handleWebVitals(envelope, method, requestPath(envelope), config.webVitals);
  if (/^\/(?:api\/)?catalog-quote-requests\/?$/.test(path))
    return handleQuoteEvent({ ...envelope, httpMethod: method }, config);
  if (method === 'OPTIONS') return optionsResponse(envelope, config);
  if (method !== 'GET') {
    return jsonResponse(envelope, config, err('BAD_REQUEST', 'Method not allowed.'), 405);
  }
  return routeGet(envelope, config);
}
