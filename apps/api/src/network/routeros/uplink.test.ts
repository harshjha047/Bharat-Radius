import { describe, expect, it } from 'vitest';
import { uplinkOf } from './uplink.js';

describe('uplinkOf (default-route interface)', () => {
  it('RouterOS 7: immediate-gw ip%iface', () => {
    expect(uplinkOf([{ gateway: '10.0.0.1', 'immediate-gw': '10.0.0.1%sfp-sfpplus1', active: 'true' }])).toBe(
      'sfp-sfpplus1',
    );
  });

  it('RouterOS 6: gateway-status "reachable via", names with spaces kept', () => {
    expect(
      uplinkOf([
        { gateway: '10.0.0.1', 'gateway-status': '10.0.0.1 reachable via  vlan 100', active: 'true' },
      ]),
    ).toBe('vlan 100');
  });

  it('an interface gateway (PPPoE client) is the uplink itself', () => {
    expect(
      uplinkOf([{ gateway: 'pppoe-out1', 'gateway-status': 'pppoe-out1 reachable', active: 'true' }]),
    ).toBe('pppoe-out1');
    expect(uplinkOf([{ gateway: 'pppoe-out1' }])).toBe('pppoe-out1');
  });

  it('lowest distance among active, enabled main-table routes wins', () => {
    expect(
      uplinkOf([
        { gateway: '10.9.0.1%ether9', distance: '1', disabled: 'true' },
        { gateway: '10.8.0.1%ether8', distance: '1', active: 'false' },
        { gateway: '10.7.0.1%ether7', distance: '1', 'routing-mark': 'isp2' },
        { gateway: '10.6.0.1%ether6', distance: '1', 'routing-table': 'isp2' },
        { gateway: '10.2.0.1%ether2', distance: '2', active: 'true' },
        { gateway: '10.1.0.1%ether1', distance: '1', active: 'true', 'routing-table': 'main' },
      ]),
    ).toBe('ether1');
  });

  it('null when nothing names an interface', () => {
    expect(uplinkOf([])).toBeNull();
    expect(uplinkOf([{ gateway: '10.0.0.1', active: 'true' }])).toBeNull();
    expect(uplinkOf([{ gateway: '10.0.0.1%ether1', disabled: 'true' }])).toBeNull();
  });
});
