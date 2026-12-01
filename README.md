# Capster

Capster hides sponsored cards in free-tier Capy conversations, both inline and above the message composer. It starts enabled. Click its toolbar logo to switch between a **green outline** (hide ads) and a **red outline** (show ads). The switch takes effect across open `capy.ai` tabs and remembers your choice in the browser profile.

## Release builds

Both browser ZIPs use the same per-build WebAssembly interpreter and opcode layout. The policy and DOM matcher ship as sealed bytecode, while the loader uses browser APIs to open and execute it. This makes the ZIPs harder to inspect in isolation; it doesn't make the policy secret. The loader carries its own key, the browser can observe the running program, and declarative network rules are readable as JSON. The repository remains the readable source.

The loader obfuscator runs without eval, anti-debugging, or self-defending code so browser compatibility and debugger-based end-to-end checks don't depend on bypassing those features. CI builds the ZIPs once per run and publishes only the same ZIPs that passed the browser matrix on the release branch.
