// Behind Cloudflare's proxy: the visitor's address comes from CF-Connecting-IP, but only for requests that really came
// from a Cloudflare server. A header sent by anyone else is ignored, so nobody can dodge rate limits by faking it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCloudflare, realIp, cloudflareClientIp } from '../src/clientIp.js';

const run = (ip, headers = {}) => {
  const req = { headers };
  Object.defineProperty(req, 'ip', { value: ip, configurable: true }); // like Express: a getter-only property
  let called = false;
  cloudflareClientIp(req, {}, () => { called = true; });
  assert.equal(called, true);
  return req.ip;
};

test('Cloudflare ranges are recognised (IPv4, IPv6, IPv4-mapped)', () => {
  assert.equal(isCloudflare('172.70.1.2'), true);
  assert.equal(isCloudflare('104.23.255.1'), true);
  assert.equal(isCloudflare('::ffff:162.158.10.20'), true);
  assert.equal(isCloudflare('2a06:98c1::5'), true);
  assert.equal(isCloudflare('102.89.33.4'), false);
  assert.equal(isCloudflare('2001:db8::1'), false);
  assert.equal(isCloudflare(''), false);
  assert.equal(isCloudflare(undefined), false);
});

test('a request from Cloudflare uses the visitor address it passes on', () => {
  assert.equal(run('172.70.1.2', { 'cf-connecting-ip': '102.89.33.4' }), '102.89.33.4');
  assert.equal(run('::ffff:162.158.10.20', { 'cf-connecting-ip': '2c0f:2a80::1' }), '2c0f:2a80::1');
});

test('the header is ignored when the request did not come from Cloudflare', () => {
  assert.equal(run('102.89.33.4', { 'cf-connecting-ip': '1.2.3.4' }), '102.89.33.4');
  assert.equal(realIp({ ip: '41.58.1.1', headers: { 'cf-connecting-ip': '8.8.8.8' } }), '41.58.1.1');
});

test('a broken or missing header from Cloudflare leaves the address unchanged', () => {
  assert.equal(run('172.70.1.2', { 'cf-connecting-ip': 'not-an-ip' }), '172.70.1.2');
  assert.equal(run('172.70.1.2', { 'cf-connecting-ip': '1.2.3.4, 5.6.7.8' }), '172.70.1.2');
  assert.equal(run('172.70.1.2', {}), '172.70.1.2');
});
