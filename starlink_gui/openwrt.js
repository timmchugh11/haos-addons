'use strict';

const http  = require('http');
const https = require('https');
const net   = require('net');

const ZERO_SESSION = '00000000000000000000000000000000';

const NEIGHBOUR_UP     = ['REACHABLE', 'DELAY', 'PROBE', 'PERMANENT'];
const PROBE_TIMEOUT_MS = 3500;
const CLIENT_CACHE_MS  = 10000;

function fmtUptime(seconds) {
    const s = Math.floor(seconds);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function httpPost(url, body) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const isHttps = parsed.protocol === 'https:';
        const lib = isHttps ? https : http;
        const payload = JSON.stringify(body);
        const options = {
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
            timeout: 8000,
            rejectUnauthorized: false, // allow self-signed certs on local LAN
        };
        const req = lib.request(options, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString()));
                } catch (e) {
                    reject(new Error(`JSON parse error: ${e.message}`));
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('OpenWrt request timed out')); });
        req.write(payload);
        req.end();
    });
}

async function ubusLogin(url, username, password) {
    const res = await httpPost(url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'call',
        params: [ZERO_SESSION, 'session', 'login', { username, password }],
    });
    const [code, data] = Array.isArray(res.result) ? res.result : [];
    if (code !== 0 || !data?.ubus_rpc_session) {
        throw new Error(`OpenWrt login failed (code ${code ?? 'unknown'})`);
    }
    return data.ubus_rpc_session;
}

async function ubusCall(url, session, object, method, params = {}) {
    const res = await httpPost(url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'call',
        params: [session, object, method, params],
    });
    const [code, data] = Array.isArray(res.result) ? res.result : [];
    if (code !== 0) throw new Error(`ubus ${object}.${method} failed (code ${code ?? 'unknown'})`);
    return data || {};
}

// /tmp/dhcp.leases lines: expiry mac ip hostname client-id
function parseDhcpLeases(raw) {
    if (typeof raw !== 'string') return [];
    return raw.split('\n').map(l => l.trim().split(/\s+/)).filter(p => p.length >= 4)
        .map(p => ({ macaddr: p[1], ipaddr: p[2], hostname: p[3] === '*' ? '' : p[3] }));
}

async function getDhcpLeases(url, session) {
    // Try luci-rpc first — works without any ACL setup on routers with LuCI installed
    try {
        const d = await ubusCall(url, session, 'luci-rpc', 'getDHCPLeases');
        if (Array.isArray(d.dhcp_leases)) return d.dhcp_leases;
    } catch (_) {}
    // Fallback: read the leases file directly (requires file read ACL in rpcd)
    try {
        const d = await ubusCall(url, session, 'file', 'read', { path: '/tmp/dhcp.leases' });
        return parseDhcpLeases(d.data);
    } catch (e) {
        console.warn('[openwrt] DHCP leases unavailable:', e.message,
            '— install luci-rpc or add file read ACL in /usr/share/rpcd/acl.d/');
        return [];
    }
}

function isPrivateIp(addr) {
    if (!addr) return false;
    return addr.startsWith('10.')
        || addr.startsWith('192.168.')
        || /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
}

function pickWan(ifaces) {
    // Prefer an interface whose UCI name contains 'wan'
    return ifaces.find(i => /wan/i.test(i.interface))
        // Fall back: first interface with a public (non-private, non-loopback) IPv4
        || ifaces.find(i => {
            const a = i['ipv4-address']?.[0]?.address;
            return a && !isPrivateIp(a) && !a.startsWith('127.');
        })
        || {};
}

function pickLan(ifaces) {
    // Prefer an interface whose UCI name contains 'lan'
    return ifaces.find(i => /lan/i.test(i.interface))
        // Fall back: first interface with a private IPv4
        || ifaces.find(i => {
            const a = i['ipv4-address']?.[0]?.address;
            return a && isPrivateIp(a);
        })
        || {};
}

function bandOf(mhz) {
    if (mhz >= 5925) return '6GHz';
    if (mhz >= 4900) return '5GHz';
    return '2.4GHz';
}

const rateText = kbit => (typeof kbit === 'number' ? `${Math.round(kbit / 1000)}M` : '');

// Clients of a zyxel.ap ubus bridge. The helper can list a station twice; keying by MAC keeps one.
// Response shape: { clients: { "mac": { macaddr: "..\n", band: "2.4GHz\n", ... } } }
async function getZyxelClients(url, session) {
    const d = await ubusCall(url, session, 'zyxel.ap', 'get_clients');
    const found = new Map();
    for (const [key, c] of Object.entries((d && d.clients) || {})) {
        const mac = (c.macaddr || key).trim().toLowerCase();
        found.set(mac, {
            band:     (c.band     || '').trim(),
            signal:   typeof c.signal === 'number' ? c.signal : null,
            txRate:   (c.tx_rate  || '').trim(),
            rxRate:   (c.rx_rate  || '').trim(),
            ssid:     (c.ssid     || '').trim(),
            hostname: (c.hostname || '').trim(),
            ipaddr:   (c.ipaddr   || '').trim(),
        });
    }
    return found;
}

// Clients of an OpenWrt device's own radios. A web login may read iwinfo, but not hostapd get_clients.
async function getRadioClients(url, session) {
    const radios = await ubusCall(url, session, 'luci-rpc', 'getWirelessDevices');
    const found = new Map();
    for (const radio of Object.values(radios)) {
        for (const iface of radio.interfaces || []) {
            if (!iface.ifname) continue;
            const info = iface.iwinfo || {};
            const list = await ubusCall(url, session, 'iwinfo', 'assoclist', { device: iface.ifname });
            for (const c of list.results || []) {
                found.set(c.mac.toLowerCase(), {
                    band:     bandOf(info.frequency || 0),
                    signal:   typeof c.signal === 'number' ? c.signal : null,
                    txRate:   rateText(c.tx?.rate),
                    rxRate:   rateText(c.rx?.rate),
                    ssid:     info.ssid || '',
                    hostname: '',
                    ipaddr:   '',
                });
            }
        }
    }
    return found;
}

// Every Wi-Fi client we know of: the zyxel.ap bridge, the router's radios and an optional second AP.
async function getWirelessClients(url, session, ap) {
    const sources = [
        ['zyxel.ap',      () => getZyxelClients(url, session)],
        ['router radios', () => getRadioClients(url, session)],
    ];
    if (ap && ap.host) {
        sources.push(['second AP', async () => {
            const apUrl = `${ap.protocol}://${ap.host}/ubus`;
            return getRadioClients(apUrl, await ubusLogin(apUrl, ap.username, ap.password));
        }]);
    }
    const results = await Promise.allSettled(sources.map(([, read]) => read()));
    const all = new Map();
    results.forEach((r, i) => {
        if (r.status === 'fulfilled') {
            for (const [mac, client] of r.value) all.set(mac, client);
        } else {
            // zyxel.ap and router radios are each missing on many setups
            const log = sources[i][0] === 'second AP' ? console.warn : console.debug;
            log(`[openwrt] ${sources[i][0]} failed:`, r.reason?.message ?? r.reason);
        }
    });
    return all;
}

// Addresses the router has heard from recently.
async function getNeighboursUp(url, session) {
    try {
        const d = await ubusCall(url, session, 'file', 'exec', { command: '/sbin/ip', params: ['-4', 'neigh', 'show'] });
        return new Set((d.stdout || '').split('\n')
            .filter(line => NEIGHBOUR_UP.some(state => line.trim().endsWith(state)))
            .map(line => line.split(/\s+/)[0]));
    } catch (e) {
        console.warn('[openwrt] neighbour table unavailable:', e.message);
        return new Set();
    }
}

// A switched-on host refuses or accepts a connection at once; a switched-off one never answers.
function answers(ip) {
    return new Promise(resolve => {
        if (!ip) return resolve(false);
        const socket = net.connect({ host: ip, port: 9 });
        const done = up => { socket.destroy(); resolve(up); };
        socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', e => done(e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'));
    });
}

// Connected clients only: everything on Wi-Fi, plus leased devices that are on the wire right now.
async function buildClientList(url, session, ap) {
    const [leases, wireless, up] = await Promise.all([
        getDhcpLeases(url, session),
        getWirelessClients(url, session, ap),
        getNeighboursUp(url, session),
    ]);

    const connected = await Promise.all(leases.map(async l => {
        const mac = (l.macaddr || '').toLowerCase();
        return Boolean(mac) && (wireless.has(mac) || up.has(l.ipaddr) || answers(l.ipaddr));
    }));

    const toClient = (mac, ipAddress, hostname, w) => ({
        mac,
        ipAddress,
        hostname,
        iface:          w ? (w.band === '5GHz' ? 3 : w.band === '6GHz' ? 4 : 2) : 1,
        signalStrength: w ? w.signal : null,
        _txRate:        w ? w.txRate : null,
        _rxRate:        w ? w.rxRate : null,
        _band:          w ? w.band : 'Ethernet',
    });

    const seen = new Set();
    const clients = [];
    leases.forEach((l, i) => {
        const mac = (l.macaddr || '').toLowerCase();
        if (!connected[i] || seen.has(mac)) return;
        seen.add(mac);
        const w = wireless.get(mac);
        clients.push(toClient(mac, l.ipaddr || '—', l.hostname || (w && w.hostname) || '', w));
    });

    // Wi-Fi clients with no lease (static address, or a lease not handed out yet)
    for (const [mac, w] of wireless) {
        if (!seen.has(mac)) clients.push(toClient(mac, w.ipaddr || '—', w.hostname || '', w));
    }
    return clients;
}

let clientCache = { key: '', at: 0, list: null };

// The dashboard asks for the summary and the client list together; build the list once for both.
function getClientList(url, session, ap) {
    const key = `${url}|${ap?.host || ''}`;
    if (clientCache.key !== key || Date.now() - clientCache.at > CLIENT_CACHE_MS) {
        clientCache = { key, at: Date.now(), list: buildClientList(url, session, ap) };
        clientCache.list.catch(() => { clientCache.at = 0; });
    }
    return clientCache.list;
}

async function getRouterSummary({ protocol, host, username, password, ap }) {
    const url = `${protocol}://${host}/ubus`;
    const PH = '—';
    const empty = {
        provider: 'openwrt',
        id: PH, hardwareVersion: PH, softwareVersion: PH, countryCode: PH,
        wanIp: PH, lanIpv4: PH, lanIpv6Count: 0,
        uptime: PH, uptimeSeconds: 0,
        totalClients: 0, clientsEthernet: 0, clients2ghz: 0, clients5ghz: 0, clients6ghz: 0,
        statCards: { wan: PH, uptime: PH, clients: '0', bands: '0 / 0 / 0' },
        error: null, raw: {},
    };

    let session;
    try {
        session = await ubusLogin(url, username, password);
    } catch (e) {
        console.warn('[openwrt] Login error:', e.message);
        return { ...empty, error: `OpenWrt login failed: ${e.message}` };
    }

    const raw = {};
    let board = {}, info = {}, wan = {}, lan = {};
    let clients = [];

    const settled = await Promise.allSettled([
        ubusCall(url, session, 'system', 'board')
            .then(d => { board = d; raw.board = d; }),
        ubusCall(url, session, 'system', 'info')
            .then(d => { info  = d; raw.info  = d; }),
        // Dump all interfaces at once — works regardless of UCI interface names
        ubusCall(url, session, 'network.interface', 'dump', {})
            .then(d => {
                const ifaces = d.interface || [];
                raw.ifaceDump = ifaces;
                wan = pickWan(ifaces);
                lan = pickLan(ifaces);
                raw.wan = wan;
                raw.lan = lan;
            }),
        getClientList(url, session, ap)
            .then(list => { clients = list; }),
    ]);

    const callNames = [
        'system.board', 'system.info',
        'network.interface dump',
        'client list',
    ];
    settled.forEach((r, i) => {
        if (r.status === 'rejected') {
            console.warn(`[openwrt] ${callNames[i]} failed:`, r.reason?.message ?? r.reason);
        }
    });

    const uptimeSeconds   = typeof info.uptime === 'number' ? info.uptime : 0;
    const uptime          = uptimeSeconds > 0 ? fmtUptime(uptimeSeconds) : PH;
    const wanIp           = wan['ipv4-address']?.[0]?.address ?? PH;
    const lanIpv4         = lan['ipv4-address']?.[0]?.address ?? PH;
    const lanIpv6Count    = Array.isArray(lan['ipv6-address']) ? lan['ipv6-address'].length : 0;
    const id              = board.hostname              ?? PH;
    const hardwareVersion = board.model                 ?? PH;
    const softwareVersion = board.release?.description ?? board.release?.version ?? PH;
    const onIface         = n => clients.filter(c => c.iface === n).length;
    const clientsEthernet = onIface(1);
    const clients2ghz     = onIface(2);
    const clients5ghz     = onIface(3);
    const clients6ghz     = onIface(4);
    const totalClients    = clients.length;

    return {
        provider: 'openwrt',
        id, hardwareVersion, softwareVersion, countryCode: PH,
        wanIp, lanIpv4, lanIpv6Count,
        uptime, uptimeSeconds,
        totalClients, clientsEthernet, clients2ghz, clients5ghz, clients6ghz,
        statCards: {
            wan:     wanIp,
            uptime,
            clients: String(totalClients),
            bands:   `${clients2ghz} / ${clients5ghz} / ${clients6ghz} / ${clientsEthernet}`,
        },
        error: null,
        raw,
    };
}

async function getRouterClients({ protocol, host, username, password, ap }) {
    const url = `${protocol}://${host}/ubus`;
    let session;
    try {
        session = await ubusLogin(url, username, password);
    } catch (e) {
        return { clients: [], _source: 'openwrt', error: `Login failed: ${e.message}` };
    }
    return { clients: await getClientList(url, session, ap), _source: 'openwrt' };
}

async function getRouterInterfaces({ protocol, host, username, password }) {
    const url = `${protocol}://${host}/ubus`;
    let session;
    try {
        session = await ubusLogin(url, username, password);
    } catch (e) {
        return { networkInterfaces: [], _source: 'openwrt', error: `Login failed: ${e.message}` };
    }
    let networkInterfaces = [];
    try {
        const devStatus = await ubusCall(url, session, 'network.device', 'status', {});
        networkInterfaces = Object.entries(devStatus).map(([name, dev]) => ({
            name,
            ethernet: { linkDetected: dev.up === true },
            rxStats: {
                bytes: dev.statistics?.rx_bytes ?? 0,
                packets: dev.statistics?.rx_packets ?? 0,
            },
            txStats: {
                bytes: dev.statistics?.tx_bytes ?? 0,
                packets: dev.statistics?.tx_packets ?? 0,
            },
        }));
    } catch (e) {
        console.warn('[openwrt] network.device status failed:', e.message);
    }
    return { networkInterfaces, _source: 'openwrt' };
}

module.exports = { getRouterSummary, getRouterClients, getRouterInterfaces, fmtUptime };
