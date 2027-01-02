---
kind: better
area: Server
---

## Hosts
A server on which nobody does anything writes next to nothing to its disk. It put two lines into its log for every request, without saying which one. With an AI that listens that was over 300 MB of writing a day. Now only a request that failed gets a line, with its address. `RUST_LOG` is respected again, also for `wabi_server`.
