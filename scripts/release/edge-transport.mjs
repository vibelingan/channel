import { isDeepStrictEqual } from 'node:util';
import { isReviewedBlogRoute } from '../blog/server-routes.mjs';

// Read-only acceptance of a single site. Do not reuse this for cache mutations.
export function assertApexEdge(domain) {
  const expectedHeaders = {
    HeadersHandler: {
      ResponseHeadersToAdd: [
        { Key: 'Cache-Control', Value: 'no-cache', Action: 'OVERWRITE_IF_EXISTS_OR_ADD' },
      ],
    },
  };
  if (
    domain.Domain !== 'supplychainsai.com' ||
    domain.DomainType !== 'HTTPSERVICE' ||
    domain.AccessType !== 'EO' ||
    domain.Protocol !== 'HTTP_TO_HTTPS' ||
    domain.Cname !== 'supplychainsai.com.eo.dnse2.com' ||
    domain.Status !== 'SUCCESS' ||
    domain.DNSStatus !== 'OK' ||
    domain.PlatformCnameDNSStatus !== 'OK' ||
    !domain.CertId ||
    domain.Enable !== true ||
    domain.IsDefault !== false ||
    !isDeepStrictEqual(domain.Extension, expectedHeaders)
  ) {
    throw Error('Unreviewed apex transport, certificate, DNS or cache policy');
  }
  const routes = domain.Routes;
  if (
    routes?.length !== 3 ||
    !routes.some((r) => isReviewedBlogRoute(r) && r.Enable) ||
    !['/', '/*'].every((path) =>
      routes.some(
        (r) =>
          r.Path === path &&
          r.UpstreamResourceType === 'STATIC_STORE' &&
          r.UpstreamResourceName === 'staticstore' &&
          r.Enable === true &&
          r.EnableAuth === false &&
          r.EnableSafeDomain === true &&
          r.EnablePathTransmission === false &&
          !r.Extension &&
          isDeepStrictEqual(r.QPSPolicy ?? {}, {}) &&
          isDeepStrictEqual(r.PathRewrite, { Prefix: '/' }),
      ),
    )
  ) {
    throw Error('Unreviewed edge origin or route settings');
  }
}
