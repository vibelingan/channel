import { setAdapter } from '@vibelingan-channel/db';
/**
 * CloudBase cloud function entrypoint for the public storefront API.
 *
 * This is an Event-style function returning an HTTP response envelope. HTTP
 * Access / gateway routing is configured later in P0.9.
 */
import { createCloudBasePublicArticles } from '@vibelingan-channel/db/article-public-reader';
import {
  createCloudCatalogSeoPageReader,
  readCatalogSeoPageOrigin,
} from '@vibelingan-channel/db/catalog-seo-pages';
import { cloudBaseAdapter, cloudStorageSdk, initCloudBase } from '@vibelingan-channel/db/cloudbase';
import { salesCaptureFromEnv } from '@vibelingan-channel/db/sales-inquiry-submission';
import { recordWebVitals } from '@vibelingan-channel/db/web-vitals';
import { setMediaStorage } from '@vibelingan-channel/media-storage';
import { createCloudBaseMediaStorage } from '@vibelingan-channel/media-storage/cloudbase';
import { optionalEnv, requireEnv } from '@vibelingan-channel/shared';
import {
  configuredWebsiteDelivery,
  submissionDelivery,
} from '../../sales-integration/src/runtime-delivery.ts';
import {
  type PublicHttpConfig,
  handlePublicApiEvent,
  parseAllowedOrigins,
} from './http-adapter.ts';
import { configureWebVitals } from './web-vitals.ts';

initCloudBase(requireEnv('TCB_ENV'));
setAdapter(cloudBaseAdapter);
setMediaStorage(createCloudBaseMediaStorage(cloudStorageSdk()));

const catalogPageOrigin = readCatalogSeoPageOrigin(process.env);
const salesCapture = salesCaptureFromEnv(process.env);
const salesAfterSave = submissionDelivery(configuredWebsiteDelivery());
const config: PublicHttpConfig = {
  webVitals: configureWebVitals(process.env, (sample) =>
    recordWebVitals(cloudStorageSdk().database(), sample),
  ),
  ...(optionalEnv('ARTICLE_PUBLIC_READ_ENABLED') === '1'
    ? {
        articles: createCloudBasePublicArticles(
          cloudStorageSdk().database(),
          createCloudBaseMediaStorage(cloudStorageSdk()),
        ),
      }
    : {}),
  ...(salesCapture ? { salesCapture } : {}),
  salesAfterSave,
  enableCatalogDetail: optionalEnv('CATALOG_DETAIL_APPROVAL_ENABLED') === '1',
  ...(catalogPageOrigin
    ? {
        catalogPages: createCloudCatalogSeoPageReader(
          cloudStorageSdk().database(),
          catalogPageOrigin,
        ),
      }
    : {}),
  enableInquiries: optionalEnv('CATALOG_RFQ_ENABLED') === '1',
  ...(optionalEnv('PUBLIC_API_BASE_URL') ? { apiBaseUrl: optionalEnv('PUBLIC_API_BASE_URL') } : {}),
  ...(optionalEnv('CORS_ALLOWED_ORIGINS')
    ? { corsAllowedOrigins: parseAllowedOrigins(optionalEnv('CORS_ALLOWED_ORIGINS')) }
    : {}),
  // Same secret the admin function signs sessions with; enables the catalog
  // routes to verify a Bearer token and attach role-gated pricing. Absent →
  // anonymous-only catalog (no gated tiers), the safe default.
  ...(optionalEnv('JWT_SECRET') ? { jwtSecret: optionalEnv('JWT_SECRET') } : {}),
};

export const main = async (event: unknown): Promise<unknown> => {
  return handlePublicApiEvent(event, config);
};
