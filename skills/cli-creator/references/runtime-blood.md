# Blood CLI setup

Use this reference after choosing [Blood](https://github.com/anomalyco/blood). It compiles to a native program. It is an early pre-alpha with no backward compatibility before 1.0, so read `blood guide` and the topics you need before you write any.

- **Check the target first.** Blood builds on Linux and on Macs with Apple silicon. Its compiler for Windows is experimental, and there is none for Intel Macs.
- **Pin the compiler.** Record its version and the SHA-256 of its archive in a script of the repository. Blood also needs Clang 16 or later, which `BLOOD_CC` can name. On Linux, install `lld` too, because Blood 0.0.19 can't link tests and development builds with GNU `ld`.
- **Parse at the edge.** Turn the arguments and each payload into a type, and return an enum of errors. The entry function maps them to an exit status and a message on stderr.
- **Keep the outside in services.** Declare what the program needs, provide the real one in the entry function, and provide a stand-in in tests.
- **Leave cryptography and TLS to an audited library or tool.** Blood's own are unaudited. For an HTTPS API, start `curl` or link an audited C library. Pass a token to `curl` through its standard input (`--config -`), because other users can read a program's arguments.
- **Test long, empty and malformed input.** The ownership checker still accepts some programs that read freed memory or give wrong answers, such as a call `f(p, g(mut p))` that uses a value and changes it at the same time.

Document an install command that builds in release mode and copies the program into `~/.local/bin`.
