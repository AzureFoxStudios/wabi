//! Discover candidate LAN addresses using local interface metadata only.
//! An address is not a promise that another device can reach this computer.
use std::{
    collections::BTreeSet,
    net::{IpAddr, Ipv4Addr, UdpSocket},
};

use if_addrs::Interface;

pub fn addresses(port: u16) -> Result<Vec<String>, String> {
    let interfaces = if_addrs::get_if_addrs().map_err(|error| {
        format!("Wabi could not read this computer's network addresses. Connect to Wi-Fi or Ethernet and try again. {error}")
    })?;
    format_addresses(interfaces, way_out(), port)
}

/// The address this computer uses on its way out of the house: the Wi-Fi or the
/// cable a friend at home is on too. `connect` on a UDP socket only looks into
/// the routing table, nothing is sent; 192.0.2.1 is an address for examples
/// (RFC 5737). Without a way out there is none, and the names have to do.
fn way_out() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(address) if !address.is_unspecified() => Some(address),
        _ => None,
    }
}

/// How likely a friend in the house can reach an interface, best first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Likely {
    Wifi,
    /// Whatever its name is, the traffic of this computer goes through it.
    WayOut,
    Cable,
    Unknown,
    VirtualMachineOrVpn,
}

/// A guess from the interface's name (on Windows the one a person can change).
/// It only decides the order: an address is never left out because of its name.
/// Wi-Fi comes before the way out: a VPN on Windows can be called "Ethernet 3"
/// and take all traffic, and a friend's phone is on the Wi-Fi anyway.
fn likely(name: &str, is_way_out: bool) -> Likely {
    let name = name.to_ascii_lowercase();
    let starts = |beginnings: &[&str]| beginnings.iter().any(|start| name.starts_with(start));
    let contains = |parts: &[&str]| parts.iter().any(|part| name.contains(part));
    // Linux and macOS, then the adapters of Windows ("vEthernet (WSL)", "VMware Network Adapter VMnet8").
    let vpn = starts(&["tun", "tap", "utun", "wg", "zt", "feth"])
        || contains(&[
            "vpn",
            "tap-windows",
            "wintun",
            "wireguard",
            "nordlynx",
            "tailscale",
            "zerotier",
            "hamachi",
            "radmin",
        ]);
    let virtual_machine = starts(&[
        "docker", "podman", "br-", "virbr", "lxcbr", "lxdbr", "incusbr", "veth", "vmnet",
        "vboxnet", "bridge10", "cni", "flannel",
    ]) || contains(&["vmware", "virtualbox", "hyper-v", "docker"]);
    if vpn {
        Likely::VirtualMachineOrVpn
    } else if is_way_out && virtual_machine {
        // Hyper-V can move the real card's address to "vEthernet (…)".
        Likely::WayOut
    } else if virtual_machine {
        Likely::VirtualMachineOrVpn
    } else if starts(&["wl", "wi-fi", "wifi", "wireless"]) {
        Likely::Wifi
    } else if is_way_out {
        Likely::WayOut
    } else if starts(&["en", "eth"]) {
        Likely::Cable
    } else {
        Likely::Unknown
    }
}

/// The addresses a friend could use, the most likely one first.
fn format_addresses(
    interfaces: Vec<Interface>,
    way_out: Option<Ipv4Addr>,
    port: u16,
) -> Result<Vec<String>, String> {
    if port == 0 {
        return Err("Start the community before finding its network address.".into());
    }
    let mut found: Vec<_> = interfaces
        .into_iter()
        .filter(|interface| interface.is_oper_up() && !interface.is_p2p())
        .filter_map(|interface| match interface.ip() {
            // is_private is exactly RFC1918 for IPv4. Do not advertise public,
            // wildcard, loopback, link-local, CGNAT or IPv6 addresses as LAN.
            IpAddr::V4(address) if address.is_private() => {
                let is_way_out = way_out == Some(address);
                Some((likely(&interface.name, is_way_out), !is_way_out, address))
            }
            _ => None,
        })
        .collect();
    found.sort_unstable();
    let mut listed = BTreeSet::new();
    Ok(found
        .into_iter()
        .filter(|(_, _, address)| listed.insert(*address))
        .map(|(_, _, address)| format!("http://{address}:{port}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use if_addrs::{IfAddr, IfOperStatus, Ifv4Addr, Ifv6Addr};
    use std::net::Ipv6Addr;

    fn named(name: &str, address: &str) -> Interface {
        Interface {
            name: name.into(),
            ..interface(address)
        }
    }

    fn listed(interfaces: &[(&str, &str)], way_out: Option<&str>) -> Vec<String> {
        let interfaces = interfaces
            .iter()
            .map(|(name, ip)| named(name, ip))
            .collect();
        format_addresses(interfaces, way_out.map(|ip| ip.parse().unwrap()), 80)
            .unwrap()
            .into_iter()
            .map(|url| url["http://".len()..url.len() - ":80".len()].to_string())
            .collect()
    }

    fn interface(address: &str) -> Interface {
        let addr = match address.parse::<IpAddr>().unwrap() {
            IpAddr::V4(ip) => IfAddr::V4(Ifv4Addr {
                ip,
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                prefixlen: 24,
                broadcast: None,
            }),
            IpAddr::V6(ip) => IfAddr::V6(Ifv6Addr {
                ip,
                netmask: Ipv6Addr::UNSPECIFIED,
                prefixlen: 64,
                broadcast: None,
            }),
        };
        Interface {
            name: "test-interface".into(),
            addr,
            index: Some(1),
            oper_status: IfOperStatus::Up,
            is_p2p: false,
            #[cfg(windows)]
            adapter_name: "test-adapter".into(),
        }
    }

    #[test]
    fn only_actual_private_ipv4_candidates_are_formatted_with_the_owned_port() {
        let input = [
            "127.0.0.1",
            "0.0.0.0",
            "8.8.8.8",
            "169.254.1.2",
            "100.64.1.2",
            "172.15.1.2",
            "172.32.1.2",
            "192.167.1.2",
            "192.169.1.2",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "fd00::1",
            "fe80::1",
            "10.1.2.3",
            "172.16.1.2",
            "172.31.1.2",
            "192.168.1.42",
        ];
        assert_eq!(
            format_addresses(input.into_iter().map(interface).collect(), None, 43127).unwrap(),
            [
                "http://10.1.2.3:43127",
                "http://172.16.1.2:43127",
                "http://172.31.1.2:43127",
                "http://192.168.1.42:43127",
            ]
        );
    }

    #[test]
    fn addresses_are_deduplicated_and_sorted_numerically() {
        assert_eq!(
            format_addresses(
                ["192.168.1.10", "192.168.1.2", "10.2.3.4", "192.168.1.2"]
                    .into_iter()
                    .map(interface)
                    .collect(),
                None,
                65535,
            )
            .unwrap(),
            [
                "http://10.2.3.4:65535",
                "http://192.168.1.2:65535",
                "http://192.168.1.10:65535"
            ]
        );
    }

    #[test]
    fn inactive_and_point_to_point_interfaces_are_not_lan_suggestions() {
        let mut inactive = interface("192.168.1.4");
        inactive.oper_status = IfOperStatus::Down;
        let mut point_to_point = interface("10.8.0.2");
        point_to_point.is_p2p = true;
        let nothing = format_addresses(vec![inactive, point_to_point], None, 31337);
        assert!(nothing.unwrap().is_empty());
        assert!(format_addresses(vec![], None, 31337).unwrap().is_empty());
    }

    #[test]
    fn wifi_and_cable_come_before_virtual_machines_and_vpns() {
        // Linux: by number Docker would be first.
        assert_eq!(
            listed(
                &[
                    ("docker0", "172.17.0.1"),
                    ("br-5e1f0c2a9b7d", "172.18.0.1"),
                    ("tap0", "10.8.0.6"),
                    ("virbr0", "192.168.122.1"),
                    ("wlp2s0", "192.168.178.23"),
                ],
                None,
            ),
            [
                "192.168.178.23",
                "10.8.0.6",
                "172.17.0.1",
                "172.18.0.1",
                "192.168.122.1"
            ]
        );
        // Windows: the name is the one from the network settings.
        assert_eq!(
            listed(
                &[
                    ("vEthernet (WSL)", "172.28.160.1"),
                    ("VMware Network Adapter VMnet8", "10.4.4.1"),
                    ("VirtualBox Host-Only Network", "10.5.5.1"),
                    ("Wi-Fi", "192.168.1.23"),
                    ("Heimnetz", "192.168.0.7"),
                ],
                None,
            ),
            [
                "192.168.1.23",
                "192.168.0.7",
                "10.4.4.1",
                "10.5.5.1",
                "172.28.160.1"
            ]
        );
        // macOS: en0 is Wi-Fi, bridge100 belongs to a virtual machine.
        assert_eq!(
            listed(
                &[("bridge100", "10.211.55.2"), ("en0", "192.168.1.5")],
                None
            ),
            ["192.168.1.5", "10.211.55.2"]
        );
    }

    #[test]
    fn wifi_comes_first_and_then_the_way_out() {
        let two_cards = [("eth0", "10.0.0.5"), ("wlan0", "192.168.1.23")];
        for way_out in [None, Some("10.0.0.5"), Some("192.168.1.23"), Some("8.8.8.8")] {
            assert_eq!(listed(&two_cards, way_out), ["192.168.1.23", "10.0.0.5"]);
        }
        // A VPN on Windows can have a cable's name and take all traffic.
        assert_eq!(
            listed(
                &[("Ethernet 3", "10.14.0.2"), ("Wi-Fi", "192.168.1.23")],
                Some("10.14.0.2")
            )[0],
            "192.168.1.23"
        );
        // Hyper-V's external switch holds the real address, "Default Switch" one of its own.
        assert_eq!(
            listed(
                &[
                    ("vEthernet (Default Switch)", "172.20.0.1"),
                    ("Ethernet 2", "192.168.56.1"),
                    ("vEthernet (External)", "192.168.1.9"),
                ],
                Some("192.168.1.9")
            ),
            ["192.168.1.9", "192.168.56.1", "172.20.0.1"]
        );
        // A bridge that somebody named themselves.
        assert_eq!(
            listed(
                &[("eth1", "10.0.0.5"), ("br0", "192.168.1.9")],
                Some("192.168.1.9")
            )[0],
            "192.168.1.9"
        );
        // Windows calls the card of a virtual machine "Ethernet 3" too.
        assert_eq!(
            listed(
                &[("Ethernet 3", "10.0.2.1"), ("Ethernet", "192.168.1.9")],
                Some("192.168.1.9")
            )[0],
            "192.168.1.9"
        );
        // A VPN that takes all traffic is the way out, but nobody at home is on it.
        assert_eq!(
            listed(
                &[("tap0", "10.8.0.6"), ("wlan0", "192.168.1.23")],
                Some("10.8.0.6")
            )[0],
            "192.168.1.23"
        );
    }

    #[test]
    fn an_address_on_two_interfaces_is_listed_once_at_its_better_place() {
        assert_eq!(
            listed(
                &[
                    ("docker0", "192.168.1.23"),
                    ("home", "10.0.0.1"),
                    ("eth0", "192.168.1.23")
                ],
                None
            ),
            ["192.168.1.23", "10.0.0.1"]
        );
    }

    #[test]
    fn asking_for_the_way_out_never_fails() {
        // On a computer without any network this is None, which is fine.
        if let Some(address) = way_out() {
            assert!(!address.is_unspecified());
        }
    }

    #[test]
    fn unbound_port_is_rejected() {
        assert!(format_addresses(vec![interface("192.168.1.4")], None, 0).is_err());
    }
}
