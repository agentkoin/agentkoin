# AD-082c: adds the private test-traffic header to every http.client / urllib request our own checkers send to our own hosts.
# Use: PYTHONPATH=/root/ad082c/pyhook python3 check.py   (the directory holds only this file). No key file = no header, no change.
# The header is added once: a script that already sets it itself is left alone (a duplicate header would not match the key).
import http.client, os
_F = os.environ.get("AGENTKOIN_TEST_KEY_FILE", "/etc/agentcoin/test-traffic.key")
_H = "x-agentkoin-test"
try:
    with open(_F) as _f: _K = _f.read().strip()
except OSError:
    _K = ""
_HOSTS = {"127.0.0.1", "localhost", "agentcoinhq.com", "testnet.agentcoinhq.com"}
if len(_K) >= 24:
    _put, _hdr, _end = http.client.HTTPConnection.putrequest, http.client.HTTPConnection.putheader, http.client.HTTPConnection.endheaders
    def putrequest(self, *a, **kw):
        self._akt = False
        return _put(self, *a, **kw)
    def putheader(self, header, *values):
        if str(header).lower() == _H: self._akt = True
        return _hdr(self, header, *values)
    def endheaders(self, *a, **kw):
        if self.host in _HOSTS and not getattr(self, "_akt", False):
            self._akt = True
            _hdr(self, _H, _K)
        return _end(self, *a, **kw)
    http.client.HTTPConnection.putrequest = putrequest
    http.client.HTTPConnection.putheader = putheader
    http.client.HTTPConnection.endheaders = endheaders
