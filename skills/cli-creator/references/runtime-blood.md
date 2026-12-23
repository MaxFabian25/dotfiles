# Blood CLI setup

Use this reference after choosing [Blood](https://github.com/anomalyco/blood). It compiles to a native program. It is new, so read `blood guide` and the topics you need before you write any.

- **Check the target first.** Blood builds on Linux and on Macs with Apple silicon. It has no compiler for Windows or Intel Macs.
- **Pin the compiler.** Record its version and the SHA-256 of its archive in a script of the repository. Blood also needs Clang 16 or later, which `BLOOD_CC` can name.
- **Parse at the edge.** Turn the arguments and each payload into a type, and return an enum of errors. The entry function maps them to an exit status and a message on stderr.
- **Keep the outside in services.** Declare what the program needs, provide the real one in the entry function, and provide a stand-in in tests.
- **Leave cryptography and TLS to an audited library or tool.** Blood's own are unaudited. For a CLI that mostly calls an HTTPS API, choose TypeScript.
- **Test long, empty and malformed input.** The ownership checker still accepts some unsafe programs.

Document an install command that builds in release mode and copies the program into `~/.local/bin`.
