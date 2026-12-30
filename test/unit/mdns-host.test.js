'use strict';

// The host name and the addresses the speakers are announced with.

const assert = require('node:assert/strict');
const os = require('node:os');
const { Announcer, hostIdentity, lanAddresses, mdnsHost, serviceName } = require('../../lib/mdns');

/**
 * @param {string} address - IPv4 address
 * @param {string} mac - Hardware address
 * @param {boolean} [internal] - Loopback
 * @returns {import('node:os').NetworkInterfaceInfoIPv4} Entry of os.networkInterfaces()
 */
const v4 = (address, mac, internal = false) => ({
    address,
    mac,
    internal,
    family: 'IPv4',
    netmask: '255.255.255.0',
    cidr: `${address}/24`,
});

const LO = v4('127.0.0.1', '00:00:00:00:00:00', true);
const TEST_HOST = {
    lo: [LO],
    docker0: [v4('172.17.0.1', '02:42:aa:00:00:01')],
    'br-0a1b2c3d4e5f': [v4('172.26.0.1', '02:42:aa:00:00:02')],
    eth0: [v4('192.168.1.15', 'dc:a6:32:00:00:15')],
};
const PROD_HOST = { lo: [LO], eth0: [v4('192.168.1.88', 'dc:a6:32:00:00:88')] };

/**
 * @param {ReturnType<typeof os.networkInterfaces>} interfaces - Interfaces
 * @param {string} [uuid] - ioBroker uuid
 * @param {string} [namespace] - Instance
 * @returns {string} Announced host name of a machine called "iobroker"
 */
const hostOf = (interfaces, uuid = 'u1', namespace = 'airplay-receiver.0') =>
    mdnsHost(hostIdentity(uuid, namespace, lanAddresses(interfaces)), 'iobroker');

describe('mDNS host name', () => {
    it('differs between two machines with the same host name, also when one is a clone', () => {
        assert.notEqual(hostOf(TEST_HOST, 'u1'), hostOf(PROD_HOST, 'u2'));
        assert.notEqual(hostOf(TEST_HOST, 'u1'), hostOf(PROD_HOST, 'u1'));
        // no network at boot: the uuid still separates them
        assert.notEqual(hostOf({}, 'u1'), hostOf({}, 'u2'));
    });

    it('differs between two instances on one machine', () => {
        assert.notEqual(hostOf(TEST_HOST, 'u1', 'airplay-receiver.0'), hostOf(TEST_HOST, 'u1', 'airplay-receiver.1'));
    });

    it('stays the same across restarts, whatever Docker and the order of the interfaces do', () => {
        assert.equal(hostOf(TEST_HOST), hostOf(TEST_HOST));
        assert.equal(hostOf(TEST_HOST), hostOf({ eth0: TEST_HOST.eth0, lo: [LO] }));
        const wlan0 = [v4('192.168.1.16', 'dc:a6:32:00:00:16')];
        assert.equal(hostOf({ eth0: TEST_HOST.eth0, wlan0 }), hostOf({ wlan0, eth0: TEST_HOST.eth0 }));
    });

    it('is one valid label in .local, which an iPhone resolves over mDNS', () => {
        assert.match(mdnsHost('x', 'ioBroker-Pi4.fritz.box'), /^iobroker-pi4-airplay-[0-9a-f]{8}\.local$/);
        assert.match(mdnsHost('x', '_'), /^iobroker-airplay-[0-9a-f]{8}\.local$/);
        assert.ok(mdnsHost('x', 'a'.repeat(200)).split('.')[0].length <= 63);
    });
});

describe('mDNS addresses', () => {
    const addresses = interfaces => lanAddresses(interfaces).map(a => a.address);

    it('leaves out Docker and other internal bridges', () => {
        assert.deepEqual(addresses(TEST_HOST), ['192.168.1.15']);
        const mac = '02:00:00:00:00:01';
        for (const name of [
            'veth12ab',
            'virbr0',
            'podman0',
            'vEthernet (Default Switch)',
            'vEthernet (WSL (Hyper-V))',
        ]) {
            assert.deepEqual(addresses({ [name]: [v4('172.20.0.1', mac)], ...PROD_HOST }), ['192.168.1.88'], name);
        }
    });

    it('leaves out the Docker bridges of a Synology, which have names of their own', () => {
        const synology = {
            lo: [LO],
            ovs_eth0: [v4('192.168.1.15', '88:c9:b3:00:00:15')],
            docker0: [v4('172.17.0.1', '02:42:7e:00:00:01')],
            'docker-3ffab8ca': [v4('172.26.0.1', '02:42:a9:00:00:02')],
        };
        assert.deepEqual(addresses(synology), ['192.168.1.15']);
        // a new Docker network gets a random hardware address: the name must not depend on it
        assert.equal(hostOf(synology), hostOf({ ovs_eth0: synology.ovs_eth0 }));
    });

    it('keeps several real LAN interfaces and bridges that carry the LAN', () => {
        const names = ['eth0', 'wlan0', 'br0', 'vmbr0', 'br-lan', 'eth0.20', 'vEthernet (External)'];
        const interfaces = Object.fromEntries(names.map((n, i) => [n, [v4(`192.168.${i}.2`, `dc:a6:32:00:00:0${i}`)]]));
        assert.equal(addresses(interfaces).length, names.length);
    });

    it('keeps the internal ones when there is nothing else', () => {
        assert.deepEqual(addresses({ docker0: TEST_HOST.docker0 }), ['172.17.0.1']);
    });

    it('announces and withdraws exactly those, under the given host name', async () => {
        const original = os.networkInterfaces;
        const announcer = new Announcer('iobroker-airplay-test.local', () => {});
        try {
            const mac = Buffer.from('021122334455', 'hex');
            announcer.publish(mac, 'Mini', 43013, () => {});
            os.networkInterfaces = () => TEST_HOST;
            const records = announcer.services[0].records();
            assert.deepEqual(
                records.filter(r => r.type === 'A').map(r => [r.name, r.data]),
                [['iobroker-airplay-test.local', '192.168.1.15']],
            );
            const srv = records.find(r => r.type === 'SRV');
            assert.equal(srv?.name, `${serviceName(mac, 'Mini')}._raop._tcp.local`);
            assert.deepEqual(srv?.data, { port: 43013, target: 'iobroker-airplay-test.local' });
        } finally {
            os.networkInterfaces = original;
            announcer.bonjour.destroy();
        }
    });
});
