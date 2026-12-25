"""Give the recorded-site test subprocess and its children the same DNS."""

import json
import os
import socket


_recorded_hosts = frozenset(json.loads(os.environ["ORKAS_TEST_REPLAY_HOSTS"]))
_resolve = socket.getaddrinfo


def _recorded_lookup(host, port, *args, **kwargs):
    # The loopback replay proxy serves these hosts. The address is only used
    # by the crawler to classify the destination before it talks to the proxy.
    return _resolve("8.8.8.8" if host in _recorded_hosts else host, port, *args, **kwargs)


socket.getaddrinfo = _recorded_lookup
