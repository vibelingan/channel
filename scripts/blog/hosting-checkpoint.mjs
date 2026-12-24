import { assertApexEdge } from '../release/edge-transport.mjs';
import { configurationStateHash } from '../release/hosting-configuration.mjs';
import { isReviewedBlogRoute } from './server-routes.mjs';
/** Record the reviewed Blog prefix; an explicit maintenance caller may also record the fixed HTTPS upgrade. */
export function assertBlogConfigurationCheckpoint(
  saved,
  current,
  siteOrigin,
  { allowHttpsUpgrade = false } = {},
) {
  if (siteOrigin !== 'https://supplychainsai.com')
    throw Error('Fixed Blog checkpoint site required');
  const strip = (input, requireBlog) => {
    const config = structuredClone(input);
    const domains = config.gateway?.Domains;
    if (
      !Array.isArray(domains) ||
      domains.length !== 1 ||
      domains[0].Domain !== 'supplychainsai.com'
    )
      throw Error('Complete Blog checkpoint configuration required');
    const routes = domains[0].Routes;
    if (!Array.isArray(routes)) throw Error('Complete routes required');
    const blog = routes.filter((r) => r.Path === '/blog');
    if (blog.length > 1 || (requireBlog && blog.length !== 1))
      throw Error('One actual Blog route required');
    if (blog.some((route) => !isReviewedBlogRoute(route) || route.Enable !== true))
      throw Error('Blog route differs from its approved target and settings');
    domains[0].Routes = routes.filter((r) => r.Path !== '/blog');
    return config;
  };
  const before = strip(saved, false);
  const after = strip(current, true);
  const prior = before.gateway.Domains[0];
  const next = after.gateway.Domains[0];
  if (next.AccessType === 'EO') {
    // Check the unstripped routes too. A transport upgrade cannot also introduce Blog.
    assertApexEdge(current.gateway.Domains[0]);
    if (prior.AccessType !== 'EO') {
      if (
        !allowHttpsUpgrade ||
        prior.AccessType !== 'DIRECT' ||
        prior.Protocol !== 'HTTP_AND_HTTPS' ||
        prior.Cname !== 'supplychainsai.com.tcbaccess.tencentcloudbase.com' ||
        !saved.gateway.Domains[0].Routes.some((r) => r.Path === '/blog')
      ) {
        throw Error('Unexpected source for apex edge upgrade');
      }
      prior.AccessType = next.AccessType;
      prior.Cname = next.Cname;
    } else if (prior.Protocol !== next.Protocol) {
      throw Error('Unexpected edge protocol change');
    }
  }
  // An explicit maintenance checkpoint may retain the same site files while recording
  // the one reviewed transport upgrade. Certificates, routes and cache remain exact.
  if (
    allowHttpsUpgrade &&
    before.gateway.Domains[0].Protocol !== after.gateway.Domains[0].Protocol
  ) {
    if (
      before.gateway.Domains[0].Protocol !== 'HTTP_AND_HTTPS' ||
      after.gateway.Domains[0].Protocol !== 'HTTP_TO_HTTPS'
    )
      throw Error('Only the reviewed HTTP to HTTPS upgrade can be checkpointed');
    before.gateway.Domains[0].Protocol = 'HTTP_TO_HTTPS';
  }
  if (configurationStateHash(before) !== configurationStateHash(after))
    throw Error('An unrelated hosting setting changed; no checkpoint accepted');
}
