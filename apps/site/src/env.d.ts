/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly PUBLIC_API_BASE_URL?: string;
  readonly PUBLIC_AI_API_BASE_URL?: string;
  readonly PUBLIC_CB_HOST?: string;
  readonly PUBLIC_CB_PROXY?: string;
  readonly PUBLIC_CATALOG_READY_DEFAULT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  /**
   * GA4 (gtag.js) dataLayer, initialized by the head snippet in
   * BaseLayout.astro; user actions push events onto it (for example
   * the OEM inquiry form's generate_lead conversion).
   */
  dataLayer?: unknown[];
}
