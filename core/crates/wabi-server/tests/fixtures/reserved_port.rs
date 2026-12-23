//! A port for a server that a test starts later, or stops and starts again.
//!
//! A test that finds a free port and lets go of it may not get it back: until
//! the server listens, the system can give the port to any other socket. A bound
//! socket that never listens keeps the port, and the server may still listen on
//! it because both allow the address to be used again.
use std::net::SocketAddr;

pub struct Port {
    pub address: SocketAddr,
    _held: Option<tokio::net::TcpSocket>,
}

impl Port {
    pub fn reserve() -> Self {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        // Windows would let a second listener in beside a running one.
        #[cfg(unix)]
        socket.set_reuseaddr(true).unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        Self {
            address: socket.local_addr().unwrap(),
            // Other systems refuse a second socket on the same address.
            _held: cfg!(target_os = "linux").then_some(socket),
        }
    }
}
