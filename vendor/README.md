# suite-shell 0.1.0

`suite-shell-0.1.0.tgz` is the unmodified [v0.1.0 archive](https://codeload.github.com/TogetherWeOwn/suite-shell/tar.gz/refs/tags/v0.1.0)
from [TogetherWeOwn/suite-shell at e020ff8](https://github.com/TogetherWeOwn/suite-shell/tree/e020ff85c0f198b81ac5c0229d12933d534826b5).
It includes the original MIT license and copyright notice in `suite-shell-0.1.0/LICENSE`.
The package is marked private. Keeping the archive here lets npm install it
without fetching a remote tarball or Git dependency.

The SHA-512 integrity value in the root lockfile matches the original pin
in Riaklo Mail (then Kofra Mail) at `39072893`. To verify the archive, compare the following
output with the part after `sha512-` in the `node_modules/suite-shell` entry.

```sh
openssl dgst -sha512 -binary vendor/suite-shell-0.1.0.tgz | openssl base64 -A
```

For upgrades, verify the upstream tag and archive contents, including
`dist/` and `LICENSE`. Update the archive, this provenance, the web workspace
dependency and the root lockfile together. Run `make deps` and `npm run build`.
