// Which destinations the server connects to, for every route the same: the
// relay, the multiplexed relay, WebSockets, Wisp and TURN.
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

// Everything that is not public unicast. A BlockList holds IPv4 rules against
// IPv4-mapped IPv6 too, however it is written. Each IPv4 range is listed again
// under NAT64's prefix: a DNS64 network resolves every IPv4-only site into
// that prefix, so it cannot be refused whole.
const PRIVATE = new BlockList();
for (const [net, bits] of [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10], // carrier-grade NAT
	['127.0.0.0', 8],
	['168.63.129.16', 32], // Azure's host agent, reachable from any of its machines
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24], // documentation
	['192.88.99.0', 24], // 6to4 anycast
	['192.168.0.0', 16],
	['198.18.0.0', 15], // benchmarking
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 3], // multicast, reserved, broadcast
]) {
	PRIVATE.addSubnet(net, bits, 'ipv4');
	PRIVATE.addSubnet(`64:ff9b::${net}`, 96 + bits, 'ipv6');
}
for (const [net, bits] of [
	['::', 96], // unspecified, loopback, IPv4-compatible
	['::ffff:0:0:0', 96], // IPv4-translated
	['64:ff9b:1::', 48], // local-use NAT64
	['100::', 64], // discard
	['2001::', 23], // IETF protocols, Teredo among them
	['2001:db8::', 32],
	['2002::', 16], // 6to4: an IPv4 address in disguise
	['3fff::', 20],
	['5f00::', 16],
	['fc00::', 7],
	['fe80::', 10],
	['fec0::', 10],
	['ff00::', 8],
])
	PRIVATE.addSubnet(net, bits, 'ipv6');

const listed = (list, ip) => {
	const family = isIP(ip);
	return !family || list.check(ip.split('%', 1)[0], family === 6 ? 'ipv6' : 'ipv4');
};

/** is this address one a page may not reach? (true for what is no address) */
export const isPrivate = (ip) => listed(PRIVATE, ip);

// The machine's own public addresses: a connection to one goes over the
// loopback, past the firewall that keeps its other ports from the internet.
// (Addresses come and go: they are read again now and then)
let own = null;
let ownUntil = 0;
/** is this one of the machine's own addresses? */
export function isOwn(ip) {
	if (Date.now() > ownUntil) {
		own = new BlockList();
		for (const list of Object.values(networkInterfaces()))
			for (const i of list ?? []) own.addAddress(i.address.split('%', 1)[0], i.family === 'IPv6' ? 'ipv6' : 'ipv4');
		ownUntil = Date.now() + 10_000;
	}
	return listed(own, ip);
}

const refusedAddress = (ip) => isPrivate(ip) || isOwn(ip);

// The ports a browser connects to for no page (https://fetch.spec.whatwg.org/#port-blocking):
// other protocols' servers, which take a request's body for commands. The
// browser sees the proxy's port only, so they are refused here.
const BAD_PORTS = new Set([
	0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514,
	515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * @param {object} o
 * @param {boolean} [o.allowPrivate]
 * @param {(url: URL, req?: import('node:http').IncomingMessage) => boolean} [o.filter]
 */
export function createGuard({ allowPrivate = false, filter } = {}) {
	/** does the operator's filter refuse this? One that throws does, and one that answers later: nothing waits for it */
	function filtered(url, req) {
		if (!filter) return false;
		let seen = url;
		if (url.hostname.endsWith('.')) {
			// (example.com. is example.com: a rule for one is meant for both)
			seen = new URL(url);
			seen.hostname = url.hostname.replace(/\.+$/, '');
		}
		try {
			const answer = filter(seen, req);
			if (typeof answer?.then !== 'function') return answer === false;
			answer.then(undefined, () => {});
			console.error('dynamo: `filter` has to answer at once, not with a promise: destination refused');
		} catch (e) {
			console.error('dynamo: `filter` threw, destination refused:', e);
		}
		return true;
	}

	return {
		/** why a URL may not be connected to, or null. (A name is looked at again once it resolves: `lookup`) */
		refusal(url, req) {
			if (url.port !== '' && BAD_PORTS.has(Number(url.port))) return 'refusing port';
			if (filtered(url, req)) return 'refused';
			const host = url.hostname.replace(/^\[|\]$/g, '');
			return !allowPrivate && isIP(host) !== 0 && refusedAddress(host) ? 'refusing private address' : null;
		},
		/** dns.lookup, failing for a name that resolves to an address no page may reach */
		lookup(host, o, cb) {
			dns.lookup(host, o, (err, addr, family) => {
				if (err) return cb(err);
				const list = Array.isArray(addr) ? addr : [{ address: addr, family }];
				if (!allowPrivate && list.some((x) => refusedAddress(x.address))) {
					const e = new Error(`refusing private address for ${host}`);
					e.code = 'EDYPRIVATE';
					return cb(e);
				}
				cb(null, addr, family);
			});
		},
	};
}
