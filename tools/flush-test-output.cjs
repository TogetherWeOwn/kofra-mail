// Node's --test-force-exit drops output still queued for a piped stdout (nodejs/node#64833).
process.stdout._handle?.setBlocking(true);
