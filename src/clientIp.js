// The visitor's real address when the site is behind Cloudflare's proxy (the orange cloud).
// Behind Cloudflare, every request reaches Railway from a Cloudflare server, so req.ip (what Railway saw) is Cloudflare's
// address: all customers would share one rate limit. Cloudflare passes the visitor's address in CF-Connecting-IP.
// That header is believed ONLY when the request really came from a Cloudflare address (their published ranges):
// anyone reaching Railway directly can send the header, but then req.ip is their own address, not Cloudflare's.
import net from 'node:net';

// https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 (they change very rarely).
const V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const V6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];
const cloudflare = new net.BlockList();
for (const c of V4) { const [a, p] = c.split('/'); cloudflare.addSubnet(a, Number(p), 'ipv4'); }
for (const c of V6) { const [a, p] = c.split('/'); cloudflare.addSubnet(a, Number(p), 'ipv6'); }

const plain = ip => String(ip || '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
/** True when this address belongs to Cloudflare. */
export function isCloudflare(ip) {
  const a = plain(ip), v = net.isIP(a);
  return v === 4 ? cloudflare.check(a, 'ipv4') : v === 6 ? cloudflare.check(a, 'ipv6') : false;
}
/** The visitor's address: CF-Connecting-IP when the request came through Cloudflare, otherwise req.ip unchanged. */
export function realIp(req) {
  const seen = req.ip;
  if (!isCloudflare(seen)) return seen;
  const cf = plain(req.headers?.['cf-connecting-ip']);
  return net.isIP(cf) ? cf : seen;
}
/** Express middleware: from here on req.ip is the visitor's real address (rate limits, audit log, new-device emails). */
export function cloudflareClientIp(req, res, next) {
  const ip = realIp(req);
  if (ip !== req.ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
  next();
}
