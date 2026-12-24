import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBlogConfigurationCheckpoint } from './blog/hosting-checkpoint.mjs';
import { planHostingCacheChange } from './hosting-cache-plan.mjs';
import { domainConfiguration } from './release-hosting-fixtures.mjs';
import { assertSafeConfiguration } from './release/hosting-configuration.mjs';

const target = { site: 'https://supplychainsai.com', envId: 'fixture' };
function pair() {
  const saved = domainConfiguration();
  const domain = saved.gateway.Domains[0];
  Object.assign(domain, {
    Domain: 'supplychainsai.com',
    DomainType: 'HTTPSERVICE',
    IsDefault: false,
    Status: 'SUCCESS',
    DNSStatus: 'OK',
    PlatformCnameDNSStatus: 'OK',
    Cname: 'supplychainsai.com.tcbaccess.tencentcloudbase.com',
    Protocol: 'HTTP_AND_HTTPS',
    Extension: {
      HeadersHandler: {
        ResponseHeadersToAdd: [
          { Key: 'Cache-Control', Value: 'no-cache', Action: 'OVERWRITE_IF_EXISTS_OR_ADD' },
        ],
      },
    },
  });
  for (const route of domain.Routes) {
    route.Extension = undefined;
    Object.assign(route, {
      PathRewrite: { Prefix: '/' },
      EnableAuth: false,
      EnablePathTransmission: false,
      EnableSafeDomain: true,
      QPSPolicy: {},
    });
  }
  domain.Routes.push({
    Path: '/blog',
    UpstreamResourceType: 'CBR',
    UpstreamResourceName: 'blog-pages',
    EnableSafeDomain: false,
    EnableAuth: false,
    EnablePathTransmission: true,
    Enable: true,
  });
  const next = structuredClone(saved);
  Object.assign(next.gateway.Domains[0], {
    AccessType: 'EO',
    Protocol: 'HTTP_TO_HTTPS',
    Cname: 'supplychainsai.com.eo.dnse2.com',
  });
  return { saved, next };
}
const upgrade = (saved, next) =>
  assertBlogConfigurationCheckpoint(saved, next, target.site, { allowHttpsUpgrade: true });
test('only the reviewed apex can retain EdgeOne, no implicit checkpoint or cache edit', () => {
  const { saved, next } = pair();
  const snapshot = structuredClone({ saved, next });
  assertSafeConfiguration(saved, target);
  assertSafeConfiguration(next, target);
  assert.throws(() => assertBlogConfigurationCheckpoint(saved, next, target.site));
  upgrade(saved, next);
  assert.throws(() => upgrade(next, saved));
  assert.throws(() =>
    planHostingCacheChange({ ...target, configuration: next, previousCacheControl: 'no-cache' }),
  );
  assert.deepEqual({ saved, next }, snapshot);
});
test('an edge checkpoint never changes the previous certificate or provider identity', () => {
  for (const delta of [
    { CertId: 'other' },
    { Cname: 'unreviewed.example' },
    { AccessType: 'CDN' },
    { Protocol: 'HTTPS_TO_HTTP' },
  ]) {
    const { saved, next } = pair();
    Object.assign(saved.gateway.Domains[0], delta);
    assert.throws(() => upgrade(saved, next));
  }
});
test('reject incomplete switches, changed routes, caches and certificates', () => {
  for (const change of [
    (d) => {
      d.Status = 'PROCESSING';
    },
    (d) => {
      d.DNSStatus = 'FAIL';
    },
    (d) => {
      d.PlatformCnameDNSStatus = 'FAIL';
    },
    (d) => {
      d.Cname = 'untrusted.example';
    },
    (d) => {
      d.CertId = '';
    },
    (d) => {
      d.Protocol = 'HTTP_AND_HTTPS';
    },
    (d) => {
      d.Extension.Cache = { Rules: [{}] };
    },
    (d) => {
      d.Extension.HeadersHandler.ResponseHeadersToAdd[0].Value = 'public, max-age=600';
    },
    (d) => {
      d.Routes[0].PathRewrite.Prefix = '/other';
    },
    (d) => {
      d.Routes[1].Extension = { Cache: { Rules: [{}] } };
    },
    (d) => {
      d.Routes[2].Enable = false;
    },
    (d) => {
      d.Routes[2].UpstreamResourceName = 'other';
    },
    (d) => {
      d.Routes.pop();
    },
    (d) => {
      d.Routes.push({ Path: '/api' });
    },
  ]) {
    const { saved, next } = pair();
    change(next.gateway.Domains[0]);
    assert.throws(() => assertSafeConfiguration(next, target), change.toString());
    assert.throws(() => upgrade(saved, next), change.toString());
  }
});
